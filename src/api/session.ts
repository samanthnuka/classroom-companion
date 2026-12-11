// Opening the dashboard in an ordinary browser tab. Inside Telegram a person is signed in by
// Telegram's signed initData; a browser has none. So the app asks for a link, from inside Telegram
// (or the bot's /dashboard does):
//   link     works once, for 10 minutes, and is trusted only to start a session
//   session  an HttpOnly cookie, good for 8 hours, sent only to /api
// Both are signed with the bot token, so the only thing stored is which links were used.

import { hex, hmac, safeEqual } from './auth';

export const LINK_SECONDS = 10 * 60;
export const SESSION_SECONDS = 8 * 3600;
export const SESSION_COOKIE = 'cc_session';

type Kind = 'link' | 'session';
export interface Claims { k: Kind; u: number; n: string; e: number }

const encoder = new TextEncoder();
const b64 = (s: string) => btoa(String.fromCharCode(...encoder.encode(s))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (ch) => ch.charCodeAt(0)));
const sign = async (botToken: string, payload: string) => hex(await hmac(await hmac(encoder.encode('classroom-companion-browser'), botToken), payload));

/** A signed token for this Telegram user. `u` is their Telegram id, `n` a one-off id, `e` the expiry in seconds. */
export async function issue(botToken: string, kind: Kind, tgId: number, seconds: number, nowMs = Date.now()) {
  const claims: Claims = { k: kind, u: tgId, n: crypto.randomUUID(), e: Math.floor(nowMs / 1000) + seconds };
  const payload = b64(JSON.stringify(claims));
  return { token: `${payload}.${await sign(botToken, payload)}`, claims };
}

/** The claims if the token is ours, of this kind and not expired. A link is never a session, nor the reverse. */
export async function verify(botToken: string, token: string | undefined, kind: Kind, nowMs = Date.now()): Promise<Claims | null> {
  if (!token || token.length > 600) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !(await sign(botToken, parts[0]).then((s) => safeEqual(s, parts[1])))) return null;
  try {
    const c = JSON.parse(unb64(parts[0])) as Claims;
    return c.k === kind && typeof c.u === 'number' && typeof c.n === 'string' && c.e * 1000 > nowMs ? c : null;
  } catch {
    return null;
  }
}

/** The address that signs this person in. The token is in the fragment, so no server or log ever sees it. */
export async function dashboardLink(botToken: string, origin: string, tgId: number) {
  return `${origin.replace(/\/+$/, '')}/#link=${(await issue(botToken, 'link', tgId, LINK_SECONDS)).token}`;
}
