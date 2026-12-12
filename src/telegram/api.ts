import type { Env } from '../env';

export class TelegramError extends Error {
  constructor(public code: number, description: string) {
    super(description);
    this.name = 'TelegramError';
  }
}

const apiBase = (env: Env) => (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');

export async function tg<T = unknown>(env: Env, method: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${apiBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    // Never let the URL (which contains the bot token) reach a log.
    throw new TelegramError(0, `network error calling ${method}: ${(err as Error).name}`);
  }
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error_code?: number; description?: string };
  if (!body.ok) throw new TelegramError(body.error_code ?? res.status, body.description ?? `${method} failed`);
  return body.result as T;
}

export type Button = { text: string; data: string } | { text: string; webApp: string } | { text: string; url: string };

export function keyboard(buttons?: Button[][]) {
  const rows = (buttons ?? []).filter((r) => r.length);
  if (!rows.length) return undefined;
  return {
    inline_keyboard: rows.map((row) =>
      row.map((b) => ('data' in b ? { text: b.text, callback_data: b.data } : 'url' in b ? { text: b.text, url: b.url } : { text: b.text, web_app: { url: b.webApp } })),
    ),
  };
}

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Plain text on purpose: user content is never interpreted as Markdown or HTML. */
export function sendMessage(env: Env, chatId: number, text: string, buttons?: Button[][]) {
  return tg<{ message_id: number }>(env, 'sendMessage', {
    chat_id: chatId,
    text: clip(text),
    reply_markup: keyboard(buttons),
  });
}

export function editMessage(env: Env, chatId: number, messageId: number, text: string, buttons?: Button[][]) {
  return tg(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: clip(text), reply_markup: keyboard(buttons) });
}

const SEND_FILE = { photo: ['sendPhoto', 'photo'], document: ['sendDocument', 'document'], voice: ['sendVoice', 'voice'] } as const;

/** Re-sends a file Telegram already holds, so a teacher can look at it without leaving the chat. */
export function sendFile(env: Env, chatId: number, kind: keyof typeof SEND_FILE, fileId: string, caption: string) {
  const [method, field] = SEND_FILE[kind];
  return tg<{ message_id?: number }>(env, method, { chat_id: chatId, [field]: fileId, caption: clip(caption, 1000) || undefined });
}

export interface Uploaded { kind: 'photo' | 'document'; fileId: string; fileUniqueId: string | null; size: number | null; mime: string }

/**
 * Hands a file to Telegram by sending it into someone's own chat with the bot (quietly), which gives back
 * the `file_id` every later send and download uses. Nothing is stored here.
 */
export async function uploadFile(
  env: Env, chatId: number, file: { bytes: ArrayBuffer; name: string; mime: string }, caption: string, asPhoto: boolean,
): Promise<Uploaded> {
  const method = asPhoto ? 'sendPhoto' : 'sendDocument';
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('caption', clip(caption, 1000));
  form.set('disable_notification', 'true');
  form.set(asPhoto ? 'photo' : 'document', new Blob([file.bytes], { type: file.mime }), file.name);
  let res: Response;
  try {
    res = await fetch(`${apiBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(25_000) });
  } catch (err) {
    throw new TelegramError(0, `network error calling ${method}: ${(err as Error).name}`);
  }
  type Piece = { file_id: string; file_unique_id?: string; file_size?: number; mime_type?: string };
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: { photo?: Piece[]; document?: Piece }; error_code?: number; description?: string };
  if (!body.ok) throw new TelegramError(body.error_code ?? res.status, body.description ?? `${method} failed`);
  const photo = body.result?.photo?.at(-1); // the biggest size Telegram made
  if (photo) return { kind: 'photo', fileId: photo.file_id, fileUniqueId: photo.file_unique_id ?? null, size: photo.file_size ?? null, mime: 'image/jpeg' };
  const doc = body.result?.document;
  if (doc) return { kind: 'document', fileId: doc.file_id, fileUniqueId: doc.file_unique_id ?? null, size: doc.file_size ?? null, mime: doc.mime_type ?? file.mime };
  throw new TelegramError(502, 'Telegram did not return the file');
}

export async function downloadFile(env: Env, fileId: string): Promise<{ bytes: ArrayBuffer; path: string } | null> {
  try {
    const file = await tg<{ file_path?: string }>(env, 'getFile', { file_id: fileId });
    if (!file.file_path) return null;
    const res = await fetch(`${apiBase(env)}/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    return { bytes: await res.arrayBuffer(), path: file.file_path };
  } catch {
    return null;
  }
}
