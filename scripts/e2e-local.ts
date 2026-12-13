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

const readRaw = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });

/** A multipart form (a file upload from the Worker): its text fields, and the file's name, size and type. */
function parseMultipart(raw: Buffer, contentType: string) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)?.slice(1).find(Boolean) ?? '';
  const fields: Record<string, any> = {};
  // latin1 keeps one character per byte, so lengths are the real sizes.
  for (const part of raw.toString('latin1').split(`--${boundary}`).slice(1, -1)) {
    const cut = part.indexOf('\r\n\r\n');
    const head = part.slice(0, cut);
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (!name) continue;
    const bytes = part.slice(cut + 4, -2);
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    fields[name] = filename === undefined ? Buffer.from(bytes, 'latin1').toString('utf8') : { name: filename, size: bytes.length, type: /content-type: ([^\r\n]+)/i.exec(head)?.[1] ?? '' };
  }
  return fields;
}

const readBody = async (req: IncomingMessage) => {
  const raw = await readRaw(req);
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('multipart/form-data')) return parseMultipart(raw, type);
  const data = raw.toString();
  return data.startsWith('{') ? JSON.parse(data) : {};
};
let uploads = 0;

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
    const message_id = 5000 + sent.length;
    const chat_id = Number(body.chat_id);
    const file = body.photo ?? body.document ?? body.voice;
    const uploaded = typeof file === 'object'; // the Worker handed over the bytes (a file chosen in the app)
    sent.push({ chat_id, message_id, text: `[${method}${uploaded ? ` upload ${file.name} ${file.size} bytes` : ` ${file}`}] ${body.caption}`, buttons: [] });
    console.log(`   bot → ${names.get(chat_id)}: [${method}${uploaded ? ` upload ${file.name} ${file.size} bytes` : ''}] ${body.caption}`);
    result = { message_id };
    if (uploaded) {
      const id = `uploaded-${++uploads}`;
      result = method === 'sendPhoto'
        ? { message_id, photo: [{ file_id: `${id}-small`, file_size: 10 }, { file_id: id, file_unique_id: `u-${id}`, file_size: file.size }] }
        : { message_id, document: { file_id: id, file_unique_id: `u-${id}`, file_size: file.size, mime_type: file.type, file_name: file.name } };
    }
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
  Meera: 1001, Anita: 1002, Vikram: 1004, Prakash: 1006, Aarav: 2001, Diya: 2002,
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

  heading('8. Files: a teacher attaches one to a task, a student hands in photos (on the real runtime)');
  const bytes = (n: number, type: string, name: string) => ({ body: Buffer.alloc(n, 7), type, name });
  const upload = async (who: Who, name: string, type: string, size: number) => {
    const res = await fetch(`${APP}/api/uploads?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { authorization: `tma ${initData(who)}`, 'content-type': type }, body: bytes(size, type, name).body,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  // A big one first: the Worker must pass 9 MB on to Telegram without trouble.
  const big = await upload('Anita', 'worksheet.pdf', 'application/pdf', 9 * 1024 * 1024);
  check('a 9 MB PDF is accepted and handed to Telegram', big.status === 200 && big.body.file?.name === 'worksheet.pdf');
  check('Telegram received all 9 MB of it', sent.some((m) => m.chat_id === PEOPLE.Anita && m.text.includes(`upload worksheet.pdf ${9 * 1024 * 1024} bytes`)));
  check('a file that is too big is refused', (await upload('Anita', 'huge.pdf', 'application/pdf', 11 * 1024 * 1024)).status === 413);
  check('a program is refused', (await upload('Anita', 'run.exe', 'application/x-msdownload', 100)).status === 415);

  const cls = (await api('Anita', '/teacher/classes')).body.classes[0].classId;
  const made = await api('Anita', '/teacher/assignments', {
    classId: cls, title: 'Read chapter 5', instructions: 'The worksheet has the questions.', dueLocal: '2026-12-28T18:00', requestId: 'e2e-file-task', attachmentIds: [big.body.file.id],
  });
  check('a task is made with the file attached', made.status === 200 && made.body.recipients > 0);
  await sleep(500);
  const aarav = sent.filter((m) => m.chat_id === PEOPLE.Aarav);
  const at = aarav.findIndex((m) => m.text.includes('Read chapter 5'));
  check('the student gets the task, and the file right behind it', at >= 0 && /^\[sendDocument uploaded-1\] 📎/.test(aarav[at + 1]?.text ?? ''));
  const open = (await api('Aarav', `/student/${me}/work`)).body.todo.find((w: any) => w.title === 'Read chapter 5');
  const file = await fetch(`${APP}/api/attachments/${open?.files?.[0]?.id}/file`, { headers: { authorization: `tma ${initData('Aarav')}` } });
  check('the student opens the teacher’s file', file.status === 200 && (await file.arrayBuffer()).byteLength > 0);
  const other = await fetch(`${APP}/api/attachments/${open?.files?.[0]?.id}/file`, { headers: { authorization: `tma ${initData('Vikram')}` } });
  check('a teacher of another section cannot', other.status === 404);

  const photoUp = await upload('Aarav', 'page1.jpg', 'image/jpeg', 300_000);
  check('the student’s photo goes to Telegram as a photo', photoUp.status === 200 && photoUp.body.file?.kind === 'photo');
  const handed = await api('Aarav', `/student/work/${open.workId}/submit`, { text: '', attachmentIds: [photoUp.body.file.id], requestId: 'e2e-file-answer' });
  check('the photo is handed in as the answer, with no typed words', handed.status === 200 && handed.body.result === 'received');
  const row = (await api('Anita', `/teacher/assignments/${made.body.assignmentId}`)).body.work.find((w: any) => w.name === 'Aarav Sharma');
  check('the teacher sees it, and can open it', row?.submissions?.[0]?.kind === 'photo' && (await fetch(`${APP}/api/submissions/${row.submissions[0].id}/file`, { headers: { authorization: `tma ${initData('Anita')}` } })).status === 200);

  heading('9. A teacher is away: a cover is asked for, and only a yes hands the section over');
  await join('Prakash', 'Prakash Menon');
  const staffOf = async (name: string) => (await api('Meera', `/coordinator/schools/${school}/people`)).body.teachers.find((t: any) => t.name === name).grants[0].staffId;
  check('Anita is made inactive', (await api('Meera', `/coordinator/teachers/${await staffOf('Anita Rao')}/inactivate`, {})).status === 200);
  const asked = await api('Meera', `/coordinator/schools/${school}/covers`, { classId: cls, subject: 'Maths', teacherId: await staffOf('Prakash Menon') });
  check('Meera asks Prakash (Maths 8A) to cover Maths 8B', asked.status === 200);
  const waiting = (await api('Prakash', '/covers/pending')).body.requests;
  check('he has one request to answer, naming the section and what it holds', waiting.length === 1 && waiting[0].className === '8B' && waiting[0].tasks >= 1);
  check('the bot asked him too, with buttons', sent.some((m) => m.chat_id === PEOPLE.Prakash && m.text.includes('Can you cover Maths for 8B?') && m.buttons.some((b) => b.text.includes('Accept'))));
  check('before he accepts, the section is not his', (await api('Prakash', '/teacher/classes')).body.classes.length === 1 && !sent.some((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('a change for Maths')));
  check('nobody else can answer it', (await api('Anita', `/covers/requests/${waiting[0].id}/accept`, {})).status === 404);
  const yes = await api('Prakash', `/covers/requests/${waiting[0].id}/accept`, {});
  check('he accepts', yes.status === 200 && yes.body.result === 'ok');
  await sleep(500);
  check('now the section is his', (await api('Prakash', '/teacher/classes')).body.classes.length === 2);
  check('and its students are told', sent.some((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('Prakash Menon will take Maths')));
  check('and Meera is told it is done', sent.some((m) => m.chat_id === PEOPLE.Meera && m.text.includes('accepted Maths for 8B')));
  check('a second answer finds it closed', (await api('Prakash', `/covers/requests/${waiting[0].id}/accept`, {})).body.result === 'closed');

  heading('10. A student is moved to the other section: carried forward, teachers told, nothing done twice');
  const eightA = (await api('Prakash', '/teacher/classes')).body.classes.find((c: any) => c.className === '8A').classId;
  const set = (title: string) => api('Prakash', '/teacher/assignments', { classId: eightA, title, instructions: `${title}, please.`, dueLocal: '2026-12-29T18:00', requestId: `e2e-move-${title}` });
  check('8A already has two Maths tasks: one like what Aarav finished in 8B, and one new', (await set('Exercise 4.2 homework')).status === 200 && (await set('Geometry chapter 3')).status === 200);
  const mark = sent.length;
  const moved = await api('Meera', `/coordinator/students/${me}/move`, { classId: eightA });
  check('Meera moves Aarav from 8B to 8A', moved.status === 200);
  await sleep(500);
  const told = sent.slice(mark);
  const once = (who: Who, part: string) => told.filter((m) => m.chat_id === PEOPLE[who] && m.text.includes(part)).length;
  check('Prakash teaches both sections and is told once, as the teacher of both', once('Prakash', 'Aarav Sharma has joined 8A from 8B') === 1 && told.some((m) => m.chat_id === PEOPLE.Prakash && m.text.includes('You teach both sections')));
  check('Vikram, who teaches 8A, is told', once('Vikram', 'Aarav Sharma has joined 8A from 8B') === 1);
  check('Meera is not sent it', once('Meera', 'has joined 8A') === 0);
  const list = (await api('Aarav', `/student/${me}/work`)).body;
  const titles = list.todo.map((w: any) => w.title);
  check('Aarav gets the new Maths task in 8A', titles.includes('Geometry chapter 3'));
  check('and not the one like what he already did', !titles.includes('Exercise 4.2 homework'));
  check('what he handed in in 8B stays on his record', list.done.some((w: any) => w.title === 'Read chapter 5' && w.status === 'submitted') && list.done.some((w: any) => w.title.startsWith('Do exercise') || w.status === 'completed'));
  check('he gets the new task the usual way, and one welcome that says what was left out', told.some((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('new Maths homework') && m.text.includes('Geometry chapter 3')) && told.filter((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('welcome to 8A') && m.text.includes('I left out 1 task')).length === 1);
  const talk = (await api('Prakash', '/teacher/today')).body.needsYou;
  check('Prakash has him in his Talk to list as a student who moved in', talk.some((p: any) => p.name === 'Aarav Sharma' && p.items.some((i: any) => i.code === 'moved_in' && i.label === 'Moved in from 8B')));
  const hist = await api('Prakash', `/teacher/students/${me}/history`);
  check('Prakash can see what he did before, in Maths, and what was left out', hist.status === 200 && hist.body.from === '8B' && hist.body.skipped.some((k: any) => k.title === 'Exercise 4.2 homework') && hist.body.earlier.length >= 1);
  check('and nobody else can: Anita, no longer teaching, is refused', (await api('Anita', `/teacher/students/${me}/history`)).status === 404);
  check('Diya, still in 8B, is refused too', (await api('Diya', `/teacher/students/${me}/history`)).status === 404);

  heading('11. Dashboards: tiles that open lists, a tile for every student, a record behind each (on the real runtime)');
  const eightB = cls;
  const mix = (await api('Prakash', '/teacher/students')).body.classes as any[];
  check('Prakash (Maths 8A and 8B) has a tile for every student of both sections (Aarav has moved from 8B to 8A)', mix.length === 2 && mix.find((c) => c.className === '8A').students.length === 32 && mix.find((c) => c.className === '8B').students.length === 30);
  const vik = (await api('Vikram', '/teacher/students')).body.classes as any[];
  check('Vikram has 8A only', vik.length === 1 && vik[0].className === '8A');
  const rec = await api('Prakash', `/teacher/students/${me}/record`);
  const recTasks = (await api('Prakash', `/teacher/students/${me}/tasks`)).body.tasks as any[];
  check('Prakash opens Aarav’s record: who he is and where he has been', rec.status === 200 && rec.body.person.name === 'Aarav Sharma' && rec.body.stays.length >= 2);
  check('with the tasks he did, what he handed in and the feedback he got', recTasks.some((t) => t.title === 'Read chapter 5' && t.submissions.length === 1) && recTasks.some((t) => t.status === 'completed' && t.feedback.some((f: any) => f.text.includes('Check the sign'))));
  check('and the log of what he did', ((await api('Prakash', `/teacher/students/${me}/activity`)).body.events as any[]).length > 3);
  const science = (await api('Vikram', `/teacher/students/${me}/tasks`)).body.tasks as any[];
  check('Vikram opens the same student but sees only Science: nothing of Maths', science.length === 0);
  check('a student cannot open another student’s record, nor a teacher who does not teach them', (await api('Diya', `/teacher/students/${me}/record`)).status === 404 && (await api('Anita', `/teacher/students/${me}/record`)).status === 404);

  const tilesBefore = (await api('Meera', `/coordinator/schools/${school}/teachers`)).body.teachers as any[];
  check('Meera has a tile for each teacher, with their sections', tilesBefore.length >= 6 && tilesBefore.find((t) => t.name === 'Prakash Menon')?.classes.length === 2 && tilesBefore.find((t) => t.name === 'Anita Rao')?.state === 'inactive');
  const prakashTile = tilesBefore.find((t) => t.name === 'Prakash Menon');
  const overview = (await api('Meera', `/coordinator/teachers/${prakashTile.staffId}/overview`)).body;
  check('opening a teacher shows their four numbers and what they cover', overview.teacher?.classes.some((c: any) => c.covering && c.className === '8B') && overview.triage.students.notJoined.length > 0);
  const classRows = (await api('Meera', `/coordinator/classes/${eightA}/students`)).body;
  check('Meera opens a section and sees its students', classRows.students?.length === 32 || classRows.length === 32);
  const mark2 = (await api('Meera', `/coordinator/students/${me}/record`)).status;
  const seen = (await api('Meera', `/coordinator/students/${me}/tasks`)).body.tasks as any[];
  check('Meera opens any student’s record, all subjects, read only', mark2 === 200 && seen.length >= recTasks.length);
  check('and that is logged', ((await api('Meera', `/coordinator/students/${me}/activity`)).body.events as any[]).length > 0);
  check('only the coordinator of that school can', (await api('Prakash', `/coordinator/students/${me}/record`)).status === 404 && (await api('Aarav', `/coordinator/schools/${school}/teachers`)).status === 404);

  const myWork = (await api('Aarav', `/student/${me}/work`)).body;
  const finishedItem = myWork.done.find((w: any) => w.status === 'completed');
  check('Aarav’s own app keeps only a line for finished work, and the teacher’s words for a week', finishedItem?.log === true && finishedItem.instructions === '' && finishedItem.submissions.length === 0 && finishedItem.feedback.length === 1 && !!finishedItem.feedbackUntil && myWork.finished.total >= 1);

  heading('12. The six improvements, on the real runtime');
  const jobErrors = () => (readFileSync(`${STATE}/worker.log`, 'utf8').match(/job_error/g) ?? []).length;
  const errorsBefore = jobErrors();
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const prakashB = (await api('Meera', `/coordinator/schools/${school}/people`)).body.teachers.find((t: any) => t.name === 'Prakash Menon').grants.find((g: any) => g.cover);
  check('Prakash is covering 8B, with no last day yet', !!prakashB && prakashB.until === null);
  check('Meera ends the cover, and asks again with a last day', (await api('Meera', '/coordinator/covers/end', { teacherId: prakashB.staffId })).status === 200
    && (await api('Meera', `/coordinator/schools/${school}/covers`, { classId: eightB, subject: 'Maths', teacherId: await staffOf('Prakash Menon'), until: day(3) })).status === 200);
  check('a day that has passed, and a day that does not exist, are refused', (await api('Meera', `/coordinator/schools/${school}/covers`, { classId: eightB, subject: 'Maths', teacherId: await staffOf('Prakash Menon'), until: day(-2) })).status === 400
    && (await api('Meera', `/coordinator/schools/${school}/covers`, { classId: eightB, subject: 'Maths', teacherId: await staffOf('Prakash Menon'), until: '2027-02-30' })).status === 400);
  const dated = (await api('Prakash', '/covers/pending')).body.requests;
  check('Prakash is asked, and the last day is in the question', dated.length === 1 && dated[0].until === day(3) && sent.some((m) => m.chat_id === PEOPLE.Prakash && m.text.includes('Can you cover Maths for 8B?') && m.text.includes(' or sooner if')));
  check('he accepts; the students are told the day and see it in their Alerts', (await api('Prakash', `/covers/requests/${dated[0].id}/accept`, {})).body.result === 'ok');
  await sleep(500);
  const alertsNow = (await api('Diya', `/alerts?for=student:${(await api('Diya', '/me')).body.students[0].studentId}`)).body.items as any[];
  check('Diya’s Alerts say who teaches Maths for now', alertsNow.some((i) => i.kind === 'cover' && i.title === 'Maths: Prakash Menon is your teacher for now'));
  const standing = (await api('Meera', `/coordinator/schools/${school}/people`)).body.teachers.find((t: any) => t.name === 'Prakash Menon').grants.find((g: any) => g.cover);
  check('and Meera sees the cover with its last day', standing?.until === day(3));

  // Nobody answers a question for a day: the minute job reminds the teacher. (Time cannot be moved here, so the request is back-dated.)
  check('Meera makes Vikram inactive, expected back tomorrow', (await api('Meera', `/coordinator/teachers/${await staffOf('Vikram Das')}/inactivate`, { backOn: day(1) })).status === 200
    && (await api('Meera', `/coordinator/schools/${school}/people`)).body.inactiveTeachers.some((t: any) => t.name === 'Vikram Das' && t.backOn === day(1)));
  check('a day in the past is refused', (await api('Meera', `/coordinator/teachers/${await staffOf('Prakash Menon')}/inactivate`, { backOn: day(-1) })).status === 400);
  const vikramKey = (await api('Meera', `/coordinator/schools/${school}/people`)).body.inactiveTeachers.find((t: any) => t.name === 'Vikram Das').key;
  // A spelling is corrected by the coordinator of that school and nobody else. Here the name sits inside the note a teacher who is away is kept under.
  check('a teacher cannot rename a teacher who is away', (await api('Prakash', `/coordinator/inactive-teachers/${vikramKey}/rename`, { name: 'Vikram Dass' })).status === 404);
  check('Meera corrects the spelling of a teacher who is away', (await api('Meera', `/coordinator/inactive-teachers/${vikramKey}/rename`, { name: 'Vikram Dass' })).status === 200
    && (await api('Meera', `/coordinator/schools/${school}/people`)).body.inactiveTeachers.some((t: any) => t.name === 'Vikram Dass'));
  check('and puts it back', (await api('Meera', `/coordinator/inactive-teachers/${vikramKey}/rename`, { name: 'Vikram Das' })).status === 200);
  check('Meera makes him active again', (await api('Meera', `/coordinator/inactive-teachers/${vikramKey}/activate`, {})).status === 200);

  // A student made inactive and active again: catch-up, and the teachers of that section are told.
  const diyaId = (await api('Diya', '/me')).body.students[0].studentId;
  await api('Prakash', '/teacher/assignments', { classId: eightB, title: 'Algebra basics', instructions: 'Algebra basics, please.', dueLocal: '2026-12-30T18:00', requestId: 'e2e-readmit-1', topic: 'Algebra' });
  check('Meera makes Diya inactive', (await api('Meera', `/coordinator/students/${diyaId}/inactivate`, {})).status === 200);
  const created = await api('Prakash', '/teacher/assignments', { classId: eightB, title: 'Ratio sheet', instructions: 'Ratio sheet, please.', dueLocal: '2026-12-31T18:00', requestId: 'e2e-readmit-2', topic: 'Ratios' });
  const markBack = sent.length;
  check('and active again, in the same section', (await api('Meera', `/coordinator/students/${diyaId}/activate`, { classId: eightB })).status === 200);
  await sleep(500);
  const backMsgs = sent.slice(markBack);
  check('Prakash is told she is back', backMsgs.some((m) => m.chat_id === PEOPLE.Prakash && m.text.includes('Diya Reddy is back in 8B')));
  check('Diya is welcomed back or simply gets the new task (nothing is lost)', ((await api('Diya', `/student/${diyaId}/work`)).body.todo as any[]).some((w) => w.title === 'Ratio sheet' && w.topic === 'Ratios'));
  check('Diya is not told twice', backMsgs.filter((m) => m.chat_id === PEOPLE.Diya && m.text.includes('welcome back')).length <= 1);

  // A student's spelling is corrected by the coordinator of that school, and by nobody else.
  const listed = async (name: string) => ((await api('Meera', `/coordinator/schools/${school}/students`)).body.students as any[]).some((s) => s.name === name);
  check('a teacher cannot rename a student', (await api('Prakash', `/coordinator/students/${diyaId}/rename`, { name: 'Diya Reddi' })).status === 404 && !(await listed('Diya Reddi')));
  check('Meera corrects a student’s spelling, and every list shows it', (await api('Meera', `/coordinator/students/${diyaId}/rename`, { name: 'Diya Reddi' })).status === 200 && await listed('Diya Reddi') && !(await listed('Diya Reddy')));
  check('a name that is not a name is turned away', (await api('Meera', `/coordinator/students/${diyaId}/rename`, { name: '12345' })).status === 400);
  check('and she puts it back', (await api('Meera', `/coordinator/students/${diyaId}/rename`, { name: 'Diya Reddy' })).status === 200 && await listed('Diya Reddy'));

  // Her own name is hers alone to change.
  const myName = async () => (await api('Meera', `/coordinator/schools/${school}`)).body.you?.name;
  check('a teacher cannot change the coordinator’s name', (await api('Prakash', `/coordinator/schools/${school}/my-name`, { name: 'Somebody Else' })).status === 404 && await myName() === 'Meera');
  check('Meera corrects her own name, and the screen says it', (await api('Meera', `/coordinator/schools/${school}/my-name`, { name: 'Meera Joshi' })).status === 200 && await myName() === 'Meera Joshi');
  check('a name a teacher has is turned away', (await api('Meera', `/coordinator/schools/${school}/my-name`, { name: 'Prakash Menon' })).status === 400);
  check('and she puts it back', (await api('Meera', `/coordinator/schools/${school}/my-name`, { name: 'Meera' })).status === 200 && await myName() === 'Meera');

  // The edit form's route, with a topic.
  const patched = await fetch(`${APP}/api/teacher/assignments/${created.body.assignmentId}`, {
    method: 'PATCH', headers: { authorization: `tma ${initData('Prakash')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Ratio sheet 2', topic: 'Ratios and proportion' }),
  });
  const patchedBody = (await patched.json()) as any;
  check('editing a task from the app works: title changed, topic kept, students told', patched.status === 200 && patchedBody.changed === true && patchedBody.told === true);
  check('and another section’s teacher cannot edit it', (await fetch(`${APP}/api/teacher/assignments/${created.body.assignmentId}`, {
    method: 'PATCH', headers: { authorization: `tma ${initData('Vikram')}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Hijack' }),
  })).status === 404);

  // The minute job on the real runtime: the reminders, the covers and the outbox, with the new queries.
  await fetch(`${APP}/__scheduled?cron=*+*+*+*+*`);
  await sleep(1500);
  await fetch(`${APP}/__scheduled?cron=*+*+*+*+*`);
  await sleep(1500);
  check('the minute job ran twice with no step failing', jobErrors() === errorsBefore);
  check('and the dated cover still stands, as its day has not come', (await api('Prakash', '/teacher/classes')).body.classes.length === 2);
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
