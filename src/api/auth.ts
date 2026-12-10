// Mini App identity. The client sends Telegram's signed initData; we verify the signature
// with the bot token and never trust anything the page says about who the user is.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app

export interface InitDataUser { id: number; first_name?: string; last_name?: string; username?: string }

export const MAX_AGE_SECONDS = 24 * 3600;
const encoder = new TextEncoder();

export async function hmac(key: ArrayBuffer | Uint8Array, message: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, encoder.encode(message));
}

export const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function validateInitData(
  initData: string,
  botToken: string,
  nowMs = Date.now(),
  maxAge = MAX_AGE_SECONDS,
): Promise<InitDataUser | null> {
  if (!initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const check = (entries: [string, string][]) => entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(encoder.encode('WebAppData'), botToken);

  // The documented string is every field except `hash`. Newer clients also send an Ed25519
  // `signature`; accept the string with or without it. Both still require the bot token.
  const entries = [...params.entries()];
  let valid = safeEqual(hex(await hmac(secret, check([...entries]))), hash);
  if (!valid && params.has('signature')) {
    valid = safeEqual(hex(await hmac(secret, check(entries.filter(([k]) => k !== 'signature')))), hash);
  }
  if (!valid) return null;

  const authDate = Number(params.get('auth_date'));
  if (!authDate || nowMs / 1000 - authDate > maxAge) return null;

  try {
    const user = JSON.parse(params.get('user') ?? '') as InitDataUser;
    return typeof user.id === 'number' ? user : null;
  } catch {
    return null;
  }
}

/** Secret Telegram must echo on every webhook call; derived so there is one secret fewer to manage. */
export async function webhookSecret(botToken: string): Promise<string> {
  return hex(await hmac(encoder.encode('classroom-companion-webhook'), botToken));
}
