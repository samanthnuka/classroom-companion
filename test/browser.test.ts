// Opening the dashboard in an ordinary browser tab: a link that works once, traded for a cookie.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { issue } from '../src/api/session';
import { app } from '../src/index';
import { MONDAY_10AM, ORIGIN, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const MINUTE = 60_000;
const JSON_HEADERS = { 'content-type': 'application/json' };
const linkToken = (url: string) => new URL(url).hash.replace(/^#link=/, '');
const trade = (w: World, link: string) => app.request('/api/session', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ link }) }, w.env);
const cookieOf = (res: Response) => /cc_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')?.[0] ?? '';
const asBrowser = (w: World, cookie: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  app.request(`/api${path}`, {
    method: init.method ?? 'GET',
    headers: { cookie, ...JSON_HEADERS, ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }, w.env);

/** From inside the app (signed in by Telegram), a link; the page then trades it for a cookie. */
async function signedIn(w: World, who: 'anita' | 'aarav' = 'anita') {
  const made = await w.api<{ url: string }>(who, '/browser-link', {});
  expect(made.status).toBe(200);
  const res = await trade(w, linkToken(made.body.url));
  expect(res.status).toBe(200);
  return { cookie: cookieOf(res), link: linkToken(made.body.url), res };
}

describe('opening the dashboard in a browser', () => {
  it('trades the link for a cookie that signs in as the same person', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const made = await w.api<{ url: string }>('anita', '/browser-link', {});
    expect(made.body.url.startsWith(`${ORIGIN}/#link=`)).toBe(true); // in the fragment: no server or log sees it

    const { cookie, res } = await signedIn(w);
    const setCookie = (res.headers.get('set-cookie') ?? '').toLowerCase();
    for (const part of ['httponly', 'secure', 'samesite=strict', 'path=/api']) expect(setCookie).toContain(part);

    const me = await (await asBrowser(w, cookie, '/me')).json() as any;
    expect(me.via).toBe('browser');
    expect(me.teachers.map((t: { name: string }) => t.name)).toEqual(['Anita Rao']);
    expect((await w.api<any>('anita', '/me')).body.via).toBe('telegram');
  });

  it('works for a student too, and shows only that student', async () => {
    const w = await new World().setup();
    await w.join('aarav');
    const { cookie } = await signedIn(w, 'aarav');
    const me = await (await asBrowser(w, cookie, '/me')).json() as any;
    expect(me.students.map((s: { name: string }) => s.name)).toEqual(['Aarav Sharma']);
    expect(me.teachers).toEqual([]);
    expect((await asBrowser(w, cookie, `/student/${me.students[0].studentId}/work`)).status).toBe(200);
  });

  it('a link works once', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const { link } = await signedIn(w);
    const again = await trade(w, link);
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: string }).error).toContain('already used');
    expect(cookieOf(again)).toBe('');
  });

  it('a link stops working after ten minutes, a cookie after eight hours', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const stale = (await w.api<{ url: string }>('anita', '/browser-link', {})).body.url;
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 11 * MINUTE));
    const late = await trade(w, linkToken(stale));
    expect(late.status).toBe(401);
    expect(((await late.json()) as { error: string }).error).toContain('expired');

    const { cookie } = await signedIn(w);
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 11 * MINUTE + 7 * 60 * MINUTE));
    expect((await asBrowser(w, cookie, '/me')).status).toBe(200);
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 11 * MINUTE + 9 * 60 * MINUTE));
    expect((await asBrowser(w, cookie, '/me')).status).toBe(401);
  });

  it('refuses a tampered token, a token for the other purpose, and one signed by someone else', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const { cookie, link } = await signedIn(w);
    const session = cookie.replace('cc_session=', '');
    const fresh = linkToken((await w.api<{ url: string }>('anita', '/browser-link', {})).body.url);

    const flipped = fresh.slice(0, -1) + (fresh.endsWith('a') ? 'b' : 'a');
    expect((await trade(w, flipped)).status).toBe(401);
    expect((await trade(w, session)).status).toBe(401); // a session is not a link
    expect((await asBrowser(w, `cc_session=${link}`, '/me')).status).toBe(401); // a link is not a session
    expect((await asBrowser(w, 'cc_session=garbage', '/me')).status).toBe(401);
    expect((await trade(w, '')).status).toBe(401);
    const foreign = (await issue('some-other-bot-token', 'link', 1002, 600)).token;
    expect((await trade(w, foreign)).status).toBe(401);
    // None of that used up the real link.
    expect((await trade(w, fresh)).status).toBe(200);
  });

  it('refuses a link for someone the system does not know', async () => {
    const w = await new World().setup();
    const res = await trade(w, (await issue(w.env.TELEGRAM_BOT_TOKEN, 'link', 987654321, 600)).token);
    expect(res.status).toBe(401);
  });

  it('a cookie cannot make more links, and a change needs the page\'s own header', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const { cookie } = await signedIn(w);
    const page = { 'x-requested-with': 'classroom-companion' };
    expect((await asBrowser(w, cookie, '/browser-link', { method: 'POST', body: {}, headers: page })).status).toBe(403);
    // Another site's page can send the cookie but cannot add that header.
    expect((await asBrowser(w, cookie, '/teacher/assignments', { method: 'POST', body: {} })).status).toBe(403);
    expect((await asBrowser(w, cookie, '/teacher/assignments', { method: 'POST', body: {}, headers: page })).status).toBe(400);
  });

  it('a cookie works with the teacher the page says it is showing, and cannot add one', async () => {
    const w = await new World().setup();
    await w.join('anita');
    const { cookie } = await signedIn(w);
    const names = async (name: string) => ((await (await asBrowser(w, cookie, '/teacher/classes', { headers: { 'x-teacher': encodeURIComponent(name) } })).json()) as { classes: { className: string }[] }).classes.map((c) => c.className);
    expect(await names('Anita Rao')).toEqual(['8B']);
    expect(await names('Farah Khan')).toEqual([]);
  });

  it('signing out clears the cookie', async () => {
    const w = await new World().setup();
    const res = await app.request('/api/session/end', { method: 'POST' }, w.env);
    expect(res.status).toBe(200);
    expect((res.headers.get('set-cookie') ?? '').toLowerCase()).toContain('max-age=0');
  });

  it('says how to get in when nobody is signed in', async () => {
    const w = await new World().setup();
    const res = await app.request('/api/me', {}, w.env);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toContain('/dashboard');
  });
});

describe('housekeeping', () => {
  it('forgets which links were used after a day, and nothing else', async () => {
    const w = await new World().setup();
    await w.join('anita');
    await w.env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('link:old', ?), ('link:new', ?)`)
      .bind(new Date(MONDAY_10AM.getTime() - 2 * 86400_000).toISOString(), new Date(MONDAY_10AM.getTime() - 3600_000).toISOString()).run();
    await w.tick(new Date('2026-12-14T05:00:00Z')); // on the hour, when the clean-up runs
    const keys = (await w.rows<{ key: string }>(`SELECT key FROM settings WHERE key LIKE 'link:%'`)).map((r) => r.key);
    expect(keys).toEqual(['link:new']);
    expect(await w.rows(`SELECT key FROM settings WHERE key = 'public_url'`)).toHaveLength(1);
  });
});

describe('/dashboard in the bot', () => {
  it('gives a linked person a button that opens the dashboard, signed in, once', async () => {
    const w = await new World().setup();
    await w.join('anita');
    await w.join('aarav');
    for (const who of ['anita', 'aarav'] as const) {
      const [reply] = await w.say(who, '/dashboard');
      const button = reply.buttons.find((b) => b.text === 'Open dashboard')!;
      expect(button.url!.startsWith(`${ORIGIN}/#link=`)).toBe(true);
      const res = await trade(w, linkToken(button.url!));
      expect(res.status).toBe(200);
      expect(((await (await asBrowser(w, cookieOf(res), '/me')).json()) as any).via).toBe('browser');
      expect((await trade(w, linkToken(button.url!))).status).toBe(401);
    }
  });

  it('gives nothing to someone who has not joined', async () => {
    const w = await new World().setup();
    const replies = await w.say('stranger', '/dashboard');
    expect(replies.flatMap((r) => r.buttons)).toEqual([]);
  });

  it('is listed in the help and the command menu text', async () => {
    const w = await new World().setup();
    await w.join('anita');
    expect((await w.say('anita', '/help'))[0].text).toContain('/dashboard');
  });
});
