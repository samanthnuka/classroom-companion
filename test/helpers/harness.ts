// Drives the real Worker (webhook route, Mini App API, cron tick) against an in-memory
// database, a fake Telegram and a scripted model.
import { createHmac } from 'node:crypto';
import { vi } from 'vitest';
import { listOpenInvites, runSetup } from '../../src/admin/setup';
import { webhookSecret } from '../../src/api/auth';
import type { Env } from '../../src/env';
import { app, tick } from '../../src/index';
import { createD1, type Stats } from './d1';
import { fakeModel } from './fake-model';

export const ORIGIN = 'https://cc.example.test';
export const TOKEN = '123456:TEST-TOKEN';

/** Monday 14 December 2026, 10:00 in India. */
export const MONDAY_10AM = new Date('2026-12-14T10:00:00+05:30');

export const PEOPLE = {
  meera: { id: 1001, name: 'Meera', invite: 'Meera' },
  anita: { id: 1002, name: 'Anita', invite: 'Anita Rao' },
  farah: { id: 1003, name: 'Farah', invite: 'Farah Khan', class: '8B' }, // she has 8A too
  vikram: { id: 1004, name: 'Vikram', invite: 'Vikram Das' },
  joseph: { id: 1005, name: 'Joseph', invite: 'Joseph Thomas' },
  // Telegram profile names deliberately differ from the roster: phones are shared.
  aarav: { id: 2001, name: 'Rohit', invite: 'Aarav Sharma' },
  diya: { id: 2002, name: 'Sunita', invite: 'Diya Reddy' },
  kabir: { id: 2003, name: 'kk', invite: 'Kabir Nair' },
  neha: { id: 2004, name: 'Neha', invite: 'Neha Verma' },
  stranger: { id: 3001, name: 'Someone', invite: '' },
} as const;
/** The named few above, or anyone added to a World with `add`. */
export type Who = keyof typeof PEOPLE | (string & {});
export interface Person { id: number; name: string; invite: string; class?: string }

export interface Sent {
  chatId: number;
  messageId: number;
  text: string;
  buttons: { text: string; data?: string; url?: string }[];
}

/** A file someone chose in the app, as it reached the fake Telegram. */
export interface Uploaded { chatId: number; method: string; name: string; size: number; mime: string; caption: string; fileId: string }

export class World {
  env: Env;
  sent: Sent[] = [];
  logs: Record<string, any>[] = [];
  modelCalls: { system: string; user: string }[] = [];
  /** Replace to script the model. Return a value, a raw string, or { httpStatus }. */
  model: (system: string, user: string) => unknown = fakeModel;
  /** Return a Telegram error code to make the next send to a chat fail. */
  failSend: (chatId: number) => number | null = () => null;
  readonly db: Stats = { queries: 0 };
  /** What the next voice note is heard as; empty means it cannot be read. */
  heard = '';
  /** Files the app handed to Telegram (the bytes themselves are not kept). */
  readonly uploads: Uploaded[] = [];
  /** Make Telegram refuse these upload methods (400), or the chat (403), to see what the app does. */
  refuseUpload: (method: string, chatId: number) => number | null = () => null;
  private uploadSeq = 0;
  readonly people: Record<string, Person> = { ...PEOPLE };
  /** Database round trips made by each simulated Worker invocation. */
  readonly invocations: { what: string; queries: number }[] = [];
  private updateId = 100;
  private messageId = 1000;

  constructor(overrides: Partial<Env> = {}) {
    this.env = { DB: createD1(this.db), TELEGRAM_BOT_TOKEN: TOKEN, SETUP_SECRET: 'setup-secret', LLM_API_KEY: 'test-key', DEMO_MODE: 'true', ...overrides };
    vi.stubGlobal('fetch', this.fetch);
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      try { this.logs.push(JSON.parse(String(line))); } catch { /* not a structured line */ }
    });
  }

  private fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    if (url.startsWith('https://api.telegram.org/')) {
      const method = url.split('/').pop()!;
      if (init?.body instanceof FormData) return this.upload(method, init.body);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'getMe') return Response.json({ ok: true, result: { username: 'cc_test_bot' } });
      if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'photos/file_1.jpg' } });
      if (method === 'sendMessage') {
        const code = this.failSend(body.chat_id);
        if (code) return Response.json({ ok: false, error_code: code, description: code === 403 ? 'Forbidden: bot was blocked by the user' : 'Internal Server Error' });
        const messageId = ++this.messageId;
        const buttons = (body.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => ({ text: b.text, data: b.callback_data, url: b.web_app?.url ?? b.url }));
        this.sent.push({ chatId: body.chat_id, messageId, text: body.text, buttons });
        return Response.json({ ok: true, result: { message_id: messageId } });
      }
      if (method === 'editMessageText') {
        const old = this.sent.find((s) => s.chatId === body.chat_id && s.messageId === body.message_id);
        if (!old) return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' });
        old.text = body.text;
        old.buttons = (body.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => ({ text: b.text, data: b.callback_data, url: b.web_app?.url ?? b.url }));
        return Response.json({ ok: true, result: { message_id: old.messageId } });
      }
      if (method === 'sendPhoto' || method === 'sendDocument' || method === 'sendVoice') {
        const code = this.failSend(body.chat_id);
        if (code) return Response.json({ ok: false, error_code: code, description: code === 403 ? 'Forbidden: bot was blocked by the user' : 'Bad Request: wrong file identifier' });
        const messageId = ++this.messageId;
        this.sent.push({ chatId: body.chat_id, messageId, text: `[${method} ${body.photo ?? body.document ?? body.voice}] ${body.caption}`, buttons: [] });
        return Response.json({ ok: true, result: { message_id: messageId } });
      }
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith('/audio/transcriptions')) return Response.json({ text: this.heard });
    if (url.endsWith('/chat/completions')) {
      const { messages } = JSON.parse(String(init?.body));
      this.modelCalls.push({ system: messages[0].content, user: messages[1].content });
      const reply = this.model(messages[0].content, messages[1].content) as any;
      if (reply?.httpStatus) return new Response(reply.body ?? 'model error', { status: reply.httpStatus });
      return Response.json({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] });
    }
    throw new Error(`unexpected network call: ${url}`);
  };

  /** The multipart upload of a file chosen in the app: Telegram keeps it and answers with a file_id. */
  private upload(method: string, form: FormData): Response {
    const chatId = Number(form.get('chat_id'));
    const failed = this.refuseUpload(method, chatId);
    if (failed) return Response.json({ ok: false, error_code: failed, description: failed === 403 ? 'Forbidden: bot was blocked by the user' : 'Bad Request: PHOTO_INVALID_DIMENSIONS' });
    const part = (form.get('photo') ?? form.get('document')) as File;
    const fileId = `up-${++this.uploadSeq}`;
    const caption = String(form.get('caption') ?? '');
    this.uploads.push({ chatId, method, name: part.name, size: part.size, mime: part.type, caption, fileId });
    this.sent.push({ chatId, messageId: ++this.messageId, text: `[${method} ${fileId}] ${caption}`, buttons: [] });
    const result = method === 'sendPhoto'
      ? { message_id: this.messageId, photo: [{ file_id: `${fileId}-s`, file_unique_id: `u-${fileId}-s`, file_size: 100 }, { file_id: fileId, file_unique_id: `u-${fileId}`, file_size: part.size }] }
      : { message_id: this.messageId, document: { file_id: fileId, file_unique_id: `u-${fileId}`, file_size: part.size, mime_type: part.type, file_name: part.name } };
    return Response.json({ ok: true, result });
  }

  /** The app's file upload: the body is the file itself, its name is in the address. */
  async uploadFile(who: Who, name: string, bytes: Uint8Array | number = 1000, mime = 'application/pdf') {
    const data = typeof bytes === 'number' ? new Uint8Array(bytes).fill(1) : bytes;
    const res = await this.counted(`POST /uploads`, () => app.request(`/api/uploads?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { authorization: `tma ${this.initData(who)}`, 'content-type': mime, 'content-length': String(data.byteLength) },
      body: data,
    }, this.env));
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  /** Any request to the API, answered as it came (for files). */
  raw(who: Who, path: string, init: RequestInit = {}) {
    return app.request(`/api${path}`, { ...init, headers: { authorization: `tma ${this.initData(who)}`, ...(init.headers as Record<string, string>) } }, this.env);
  }

  async setup() {
    await runSetup(this.env, 'seed', ORIGIN);
    // The classes have been running for a month: a task that fell due earlier fell due while the students were already in the class.
    await this.env.DB.prepare('UPDATE enrolments SET started_at = ?').bind(new Date(Date.now() - 30 * 86_400_000).toISOString()).run();
    return this;
  }

  /** A phone for anyone else on the roster. */
  add(who: Who, person: Person) {
    this.people[who] = person;
  }

  async code(who: Who) {
    const person = this.people[who];
    const invite = (await listOpenInvites(this.env.DB)).find((i) => i.name === person.invite && (!person.class || i.class === person.class));
    if (!invite) throw new Error(`no open invite for ${who}`);
    return invite.code;
  }

  private async counted<T>(what: string, run: () => T | Promise<T>): Promise<T> {
    const before = this.db.queries;
    // SHOW_HEAVY=40 prints what any request that makes more than 40 queries spent them on.
    const watch = Number(process.env.SHOW_HEAVY) || 0;
    if (watch) this.db.trace = [];
    const result = await run();
    const used = this.db.queries - before;
    this.invocations.push({ what, queries: used });
    if (watch && used > watch) process.stdout.write(`\n== ${used} queries: ${what}\n${this.db.trace!.map((t, i) => `${String(i + 1).padStart(3)} ${t}`).join('\n')}\n`);
    this.db.trace = undefined;
    return result;
  }

  async deliver(update: Record<string, unknown>, secret?: string) {
    const headers = { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret ?? (await webhookSecret(TOKEN)) };
    const what = (update as any).message?.text ?? (update as any).callback_query?.data ?? 'update';
    return this.counted(what, () => app.request('/telegram/webhook', { method: 'POST', headers, body: JSON.stringify(update) }, this.env));
  }

  private from(who: Who) {
    return { id: this.people[who].id, first_name: this.people[who].name };
  }

  update(who: Who, message: Record<string, unknown>) {
    const id = ++this.updateId;
    return { update_id: id, message: { message_id: id, from: this.from(who), chat: { id: this.people[who].id, type: 'private' }, ...message } };
  }

  /** Messages this person received while `action` ran. */
  private async received(who: Who, action: () => Promise<unknown>) {
    const start = this.sent.length;
    await action();
    return this.sent.slice(start).filter((s) => s.chatId === this.people[who].id);
  }

  say(who: Who, text: string, extra: Record<string, unknown> = {}) {
    return this.received(who, () => this.deliver(this.update(who, { text, ...extra })));
  }

  photo(who: Who, uniqueId: string, caption?: string, extra: Record<string, unknown> = {}) {
    return this.received(who, () => this.deliver(this.update(who, { caption, photo: [{ file_id: `file-${uniqueId}`, file_unique_id: uniqueId }], ...extra })));
  }

  document(who: Who, fileName: string, caption?: string, extra: Record<string, unknown> = {}) {
    const id = `doc-${fileName}-${this.updateId}`;
    return this.received(who, () => this.deliver(this.update(who, { caption, document: { file_id: id, file_unique_id: id, file_name: fileName, mime_type: 'application/pdf' }, ...extra })));
  }

  voice(who: Who, heard: string, extra: Record<string, unknown> = {}) {
    this.heard = heard;
    const id = `voice-${this.updateId}`;
    return this.received(who, () => this.deliver(this.update(who, { voice: { file_id: id, file_unique_id: id, mime_type: 'audio/ogg' }, ...extra })));
  }

  /** Anything with no text and no file the bot reads: a sticker, a video, a location. */
  other(who: Who, message: Record<string, unknown>) {
    return this.received(who, () => this.deliver(this.update(who, message)));
  }

  tap(who: Who, data: string, messageId = 1) {
    const id = ++this.updateId;
    // As Telegram does, send the buttons of the tapped message along with it.
    const on = this.sent.find((s) => s.messageId === messageId);
    const reply_markup = on && { inline_keyboard: [on.buttons.map((b) => ({ text: b.text, callback_data: b.data }))] };
    return this.received(who, () => this.deliver({
      update_id: id,
      callback_query: { id: String(id), from: this.from(who), data, message: { message_id: messageId, reply_markup, chat: { id: this.people[who].id, type: 'private' } } },
    }));
  }

  inbox(who: Who) {
    return this.sent.filter((s) => s.chatId === this.people[who].id);
  }

  /** Press a button the person can actually see (the newest message that has it). */
  press(who: Who, label: string) {
    const message = [...this.inbox(who)].reverse().find((s) => s.buttons.some((b) => b.text.includes(label)));
    const button = message?.buttons.find((b) => b.text.includes(label));
    if (!button?.data) throw new Error(`${who} has no button "${label}". Last message: ${this.inbox(who).at(-1)?.text}`);
    return this.tap(who, button.data, message!.messageId);
  }

  async join(who: Who) {
    // A teacher's codes made together open with any of them: the second section's link is used when the first joins.
    const person = this.people[who];
    const open = (await listOpenInvites(this.env.DB)).some((i) => i.name === person.invite && (!person.class || i.class === person.class));
    if (!open && person.class && await this.env.DB.prepare(`SELECT 1 FROM invites WHERE kind = 'teacher' AND display_name = ? AND used_at IS NOT NULL`).bind(person.invite).first()) return null;
    await this.say(who, `/start ${await this.code(who)}`);
    return this.press(who, 'Yes');
  }

  initData(who: Who, { token = TOKEN, authDate = Math.floor(Date.now() / 1000) } = {}) {
    const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'test', user: JSON.stringify(this.from(who)) });
    const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(token).digest();
    params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
    return params.toString();
  }

  async api<T = any>(who: Who, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', headers: Record<string, string> = {}) {
    const res = await this.counted(`${method} ${path}`, () => app.request(`/api${path}`, {
      method,
      headers: { authorization: `tma ${this.initData(who)}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, this.env));
    return { status: res.status, body: (await res.json().catch(() => null)) as T };
  }

  tick(now: Date = new Date()) {
    return this.counted('cron tick', () => tick(this.env, now));
  }

  async rows<T = any>(sql: string, ...params: unknown[]) {
    return (await this.env.DB.prepare(sql).bind(...params).all<T>()).results;
  }

  events() {
    return this.logs.map((l) => l.event as string);
  }

  /** Handlers swallow errors to keep the bot polite; tests must not. */
  problems() {
    return this.logs.filter((l) => ['error', 'update_failed', 'webhook_error', 'api_error', 'job_error'].includes(l.event));
  }
}

export const studentId = async (w: World, name: string) => (await w.rows<{ id: number }>('SELECT id FROM students WHERE name = ?', name))[0].id;
export const workId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT w.id FROM work w JOIN students s ON s.id = w.student_id WHERE s.name = ? ORDER BY w.id DESC', name))[0].id;
