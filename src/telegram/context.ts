import type { Env } from '../env';
import { nowIso, one, run } from '../lib/db';
import type { Principal } from '../domain/access';
import { sendMessage, type Button } from './api';

export interface Ctx {
  env: Env;
  db: D1Database;
  p: Principal;
  chatId: number;
  publicUrl: string | null;
  now: Date;
  /** The message whose button was tapped. */
  tapped?: number;
}

export interface IncomingFile {
  kind: 'photo' | 'document' | 'voice';
  fileId: string;
  fileUniqueId: string;
  fileName?: string;
  mime?: string;
}

export interface Incoming {
  messageId: number;
  text: string; // message text, caption, or a voice transcript
  replyToMessageId?: number;
  albumId?: string; // photos or files picked together arrive as separate messages with one id
  file?: IncomingFile;
}

/** A direct reply to something the person just did (sent now, not queued). */
export const say = (ctx: Ctx, text: string, buttons?: Button[][]) => sendMessage(ctx.env, ctx.chatId, text, buttons);

export const sourceKey = (ctx: Ctx, messageId: number) => `tg:${ctx.chatId}:${messageId}`;

// ---- "what are we waiting for from this person" (one thing at a time, 15 minutes) ----

export async function setState(ctx: Ctx, state: string, data: Record<string, unknown>) {
  await run(
    ctx.db,
    `INSERT INTO chat_state (user_id, state, data, expires_at) VALUES (?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, data = excluded.data, expires_at = excluded.expires_at`,
    ctx.p.user.id, state, JSON.stringify(data), nowIso(new Date(ctx.now.getTime() + 15 * 60_000)),
  );
}

export async function peekState(ctx: Ctx): Promise<{ state: string; data: any } | null> {
  const row = await one<{ state: string; data: string }>(
    ctx.db, `SELECT state, data FROM chat_state WHERE user_id = ? AND expires_at > ?`, ctx.p.user.id, nowIso(ctx.now),
  );
  return row ? { state: row.state, data: JSON.parse(row.data) } : null;
}

/** Atomically consume a pending state, so a double-tapped button acts once. */
export async function takeState(ctx: Ctx, state: string): Promise<any | null> {
  const row = await one<{ data: string }>(
    ctx.db,
    `DELETE FROM chat_state WHERE user_id = ? AND state = ? AND expires_at > ? RETURNING data`,
    ctx.p.user.id, state, nowIso(ctx.now),
  );
  return row ? JSON.parse(row.data) : null;
}

export const clearState = (ctx: Ctx) => run(ctx.db, `DELETE FROM chat_state WHERE user_id = ?`, ctx.p.user.id);
