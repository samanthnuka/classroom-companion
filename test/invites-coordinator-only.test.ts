// Teachers teach; the school's people are the coordinator's. A teacher cannot add a student, see or send an invite code or
// link, reset a student's link, or invite another teacher. Not by a button (the page tests are in app-ui.test.ts), and not
// by calling the server with an id they were never shown: every one of those calls is refused and changes nothing.
// What these tests protect: the six teachers of the pilot, in both of their sections, and that Meera still can.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busySchool, TEACHERS } from './helpers/busy-school';
import { MONDAY_10AM, type World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** What an invite looks like anywhere in a response: the code, which is also at the end of every link. */
const INVITE = /CC-[A-Z2-9]{4}-[A-Z2-9]{4}/i;

const get = (w: World, who: string, path: string) => w.api<any>(who, path, undefined, 'GET');
const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const count = async (w: World, sql: string) => Number((await w.rows<{ n: number }>(sql))[0].n);
const sections = async (w: World) => w.rows<{ id: number; name: string }>(`SELECT id, name FROM classes WHERE school_id = 1 ORDER BY name`);
/** A student of the section who has not joined, and one who has. */
const waiting = async (w: World, classId: number) => (await w.rows<{ id: number }>(
  `SELECT s.id FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? AND s.user_id IS NULL ORDER BY s.id`, classId))[0].id;
const joined = async (w: World, classId: number) => (await w.rows<{ id: number }>(
  `SELECT s.id FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? AND s.user_id IS NOT NULL ORDER BY s.id`, classId))[0].id;

/** Everything about invites, students and teachers that a refused call must leave as it was. */
const snapshot = async (w: World) => ({
  students: await count(w, `SELECT COUNT(*) AS n FROM students`),
  invites: await count(w, `SELECT COUNT(*) AS n FROM invites`),
  open: await count(w, `SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL`),
  linked: await count(w, `SELECT COUNT(*) AS n FROM students WHERE user_id IS NOT NULL`),
});

describe('a teacher cannot add students or issue invites', () => {
  for (const who of TEACHERS) {
    it(`${who}: every such call is refused, in either section, and nothing changes`, async () => {
      const w = await busySchool();
      const before = await snapshot(w);
      expect(before.linked).toBeGreaterThan(0);

      for (const cls of await sections(w)) {
        const refused = `${who} on ${cls.name}`;
        expect((await post(w, who, `/classes/${cls.id}/students`, { names: ['Zoya Farooqui'] })).status, `${refused}: add a student`).toBe(404);
        expect((await get(w, who, `/coordinator/classes/${cls.id}/roster`)).status, `${refused}: the roster with codes`).toBe(404);
        expect((await post(w, who, `/coordinator/classes/${cls.id}/teachers`, { name: 'New Teacher', subject: 'Maths' })).status, `${refused}: invite a teacher`).toBe(404);
        // "Reset link" unlinks a student who has joined, so it matters most for them.
        for (const id of [await waiting(w, cls.id), await joined(w, cls.id)]) {
          expect((await post(w, who, `/students/${id}/reinvite`)).status, `${refused}: reset the link of ${id}`).toBe(404);
        }
      }
      expect(await snapshot(w)).toEqual(before);
      const denied = await count(w, `SELECT COUNT(*) AS n FROM events WHERE type = 'access_denied'`);
      expect(denied, 'each refusal is logged').toBeGreaterThanOrEqual((await sections(w)).length * 4);
    });

    it(`${who}: no invite code or link is in anything the app sends`, async () => {
      const w = await busySchool();
      const classes: any[] = (await get(w, who, '/teacher/classes')).body.classes;
      expect(classes.length).toBeGreaterThan(0);
      // The roster still says who is in the section and who has joined...
      for (const c of classes) {
        expect(c.students.length, c.className).toBeGreaterThan(0);
        expect(c.students.some((s: any) => !s.linked), `${c.className} has someone who has not joined`).toBe(true);
        for (const s of c.students) expect(Object.keys(s).sort(), `${who} ${c.className} ${s.name}`).toEqual(['linked', 'name', 'studentId']);
      }

      // ...and nothing else a teacher is sent has a code in it: not Today, the lists, a record of someone who has not joined, or one who has.
      const paths = ['/me', '/teacher/today', '/teacher/students', '/teacher/assignments', '/teacher/activity'];
      for (const c of classes) {
        for (const id of [await waiting(w, c.classId), await joined(w, c.classId)]) {
          paths.push(`/teacher/students/${id}/record`, `/teacher/students/${id}/tasks`, `/teacher/students/${id}/activity`);
        }
      }
      for (const path of paths) {
        const r = await get(w, who, path);
        expect(r.status, `${who} ${path}`).toBe(200);
        expect(JSON.stringify(r.body), `${who} ${path}`).not.toMatch(INVITE);
        expect(JSON.stringify(r.body), `${who} ${path}`).not.toMatch(/t\.me\//);
      }
      const record = (await get(w, who, `/teacher/students/${await waiting(w, classes[0].classId)}/record`)).body;
      expect(record.person.linked).toBe(false);
      expect(record.person.invite).toBeNull();
    });
  }
});

describe('the coordinator still has all of it', () => {
  it('sees the codes and links of those who have not joined, and none for those who have', async () => {
    const w = await busySchool();
    for (const cls of await sections(w)) {
      const { status, body } = await get(w, 'meera', `/coordinator/classes/${cls.id}/roster`);
      expect(status).toBe(200);
      for (const s of body.students) {
        if (s.linked) expect(s, s.name).toMatchObject({ code: null, link: null });
        else { expect(s.code, s.name).toMatch(INVITE); expect(s.link, s.name).toContain(s.code); }
      }
      expect(body.students.some((s: any) => !s.linked)).toBe(true);
    }
  });

  it('adds a student and gets a code for them', async () => {
    const w = await busySchool();
    const [a] = await sections(w);
    const r = await post(w, 'meera', `/classes/${a.id}/students`, { names: ['Zoya Farooqui'] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.added).toHaveLength(1);
    expect(r.body.added[0].code).toMatch(INVITE);
    expect(await count(w, `SELECT COUNT(*) AS n FROM students WHERE name = 'Zoya Farooqui'`)).toBe(1);
  });

  it('resets a link: the old code stops and a new one is made', async () => {
    const w = await busySchool();
    const [a] = await sections(w);
    const id = await waiting(w, a.id);
    const [old] = await w.rows<{ code: string }>(`SELECT code FROM invites WHERE student_id = ? AND used_at IS NULL AND revoked_at IS NULL`, id);
    const r = await post(w, 'meera', `/students/${id}/reinvite`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.code).toMatch(INVITE);
    expect(r.body.code).not.toBe(old.code);
    expect((await w.rows<{ revoked_at: string | null }>(`SELECT revoked_at FROM invites WHERE code = ?`, old.code))[0].revoked_at).not.toBeNull();
  });

  it('invites a teacher to a section', async () => {
    const w = await busySchool();
    const [a] = await sections(w);
    const r = await post(w, 'meera', `/coordinator/classes/${a.id}/teachers`, { name: 'New Teacher', subject: 'Maths' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.code).toMatch(INVITE);
  });

  it('opens the record of a student who has not joined with the invite to send, and one who has with none', async () => {
    const w = await busySchool();
    const [a] = await sections(w);
    const waits = (await get(w, 'meera', `/coordinator/students/${await waiting(w, a.id)}/record`)).body.person;
    expect(waits.invite.code).toMatch(INVITE);
    expect(waits.invite.link).toContain(waits.invite.code);
    expect((await get(w, 'meera', `/coordinator/students/${await joined(w, a.id)}/record`)).body.person.invite).toBeNull();
  });
});
