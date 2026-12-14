// The coordinator corrects a spelling: a student's name or a teacher's. Only the coordinator of that person's school can.
//
// What these tests protect: the name changes everywhere the person is kept or shown, because a teacher is found by name (a
// change in one place would split them in two and take the Both button, or the phone's chosen teacher, with it); a teacher,
// a student, or another school's people cannot do it and nothing changes when they try; and a name that cannot be kept is turned
// away. No name goes into the server log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInvite } from '../src/domain/onboarding';
import { busySchool, TEACHERS } from './helpers/busy-school';
import { MONDAY_10AM, PEOPLE, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';
const RIVER = 'Riverside High School';

/** Greenfield: Meera; Anita (Maths 8B), Prakash (Maths 8A), Farah (English, both sections); Aarav and Diya (8B), Kabir (8A) have joined. */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  w.add('farah8a', { ...PEOPLE.farah, class: '8A' });
  for (const who of ['meera', 'anita', 'prakash', 'farah', 'farah8a', 'aarav', 'diya', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const get = (w: World, who: string, path: string) => w.api<any>(who, path);
const schoolId = async (w: World, name = GREEN) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', name))[0].id;
const classId = async (w: World, name: string, school = GREEN) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, school))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;
const people = async (w: World) => (await get(w, 'meera', `/coordinator/schools/${await schoolId(w)}/people`)).body;
const nameOf = async (w: World, id: number) => (await w.rows<{ name: string }>('SELECT name FROM students WHERE id = ?', id))[0].name;
const count = async (w: World, sql: string, ...params: unknown[]) => Number((await w.rows<{ n: number }>(sql, ...params))[0].n);
const renamedEvents = (w: World, type: string) => count(w, 'SELECT COUNT(*) AS n FROM events WHERE type = ?', type);

describe('the coordinator corrects a student’s name', () => {
  it('changes it where it is kept and shown, and keeps old → new in the Activity without printing either', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    const r = await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name: '  Aarav   Sharman ' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ ok: true, name: 'Aarav Sharman', changed: true });

    expect(await nameOf(w, sid)).toBe('Aarav Sharman');
    expect(await w.rows('SELECT DISTINCT display_name FROM invites WHERE student_id = ?', sid)).toEqual([{ display_name: 'Aarav Sharman' }]);
    // Everyone who sees students sees the new spelling, and nobody still sees the old one.
    const everyone = JSON.stringify([
      (await get(w, 'meera', `/coordinator/schools/${await schoolId(w)}/students`)).body,
      (await get(w, 'meera', `/coordinator/students/${sid}/record`)).body,
      (await get(w, 'anita', '/teacher/classes')).body,
      (await get(w, 'aarav', '/me')).body,
      await people(w),
    ]);
    expect(everyone).toContain('Aarav Sharman');
    expect(everyone).not.toContain('Aarav Sharma"');

    const history = (await get(w, 'meera', `/coordinator/students/${sid}/activity`)).body.events;
    expect(history.find((e: any) => e.type === 'student_renamed')).toMatchObject({ detail: 'Aarav Sharma → Aarav Sharman' });
    // The server log says it happened, and who did it, but not whose name: they are children.
    const logged = w.logs.filter((l) => l.event === 'student_renamed');
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toHaveProperty('detail');
    expect(JSON.stringify(w.logs)).not.toContain('Sharman');
    expect(w.problems()).toEqual([]);
  });

  it('tidies the spaces, accepts a change of capitals, and says nothing changed when nothing did', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    expect((await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name: ' aarav   SHARMA ' })).body).toMatchObject({ name: 'aarav SHARMA', changed: true });
    expect((await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name: 'Aarav Sharma' })).body).toMatchObject({ name: 'Aarav Sharma', changed: true });
    expect(await renamedEvents(w, 'student_renamed')).toBe(2);

    // The same name again, or the same with stray spaces: not a change, and not a line in the Activity.
    for (const same of ['Aarav Sharma', '  Aarav   Sharma  ']) {
      expect((await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name: same })).body).toEqual({ ok: true, name: 'Aarav Sharma', changed: false });
    }
    expect(await renamedEvents(w, 'student_renamed')).toBe(2);
  });

  it('keeps a name in any script, and turns away what cannot be a name', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    for (const fine of ['అనిత రావు', 'अनिता राव', 'Zoë D’Souza-Pereira', 'K. Venkata Rao Jr.', 'Ma Ra']) {
      const r = await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name: fine });
      expect(r.status, fine).toBe(200);
      expect(await nameOf(w, sid)).toBe(fine);
    }
    const before = await nameOf(w, sid);
    const events = await renamedEvents(w, 'student_renamed');
    const bad: [string, RegExp][] = [
      ['', /Write the name/], ['   ', /Write the name/], ['x'.repeat(81), /80 characters/], ['12345', /needs letters/], ['!!! ???', /needs letters/],
      ['Aarav\u0000Sharma', /cannot be used/], ['Aarav ‮amrahs', /cannot be used/],
    ];
    for (const [name, message] of bad) {
      const r = await post(w, 'meera', `/coordinator/students/${sid}/rename`, { name });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.body.error, JSON.stringify(name)).toMatch(message);
    }
    expect((await post(w, 'meera', `/coordinator/students/${sid}/rename`, {})).status).toBe(400);
    expect(await nameOf(w, sid)).toBe(before);
    expect(await renamedEvents(w, 'student_renamed')).toBe(events);
  });

  it('does not make two students of one section the same, but lets the other section have the name', async () => {
    const w = await school();
    const inA = await w.rows<{ id: number; name: string }>(
      `SELECT s.id, s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? ORDER BY s.id LIMIT 2`, await classId(w, '8A'));
    const inB = await w.rows<{ id: number; name: string }>(
      `SELECT s.id, s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? ORDER BY s.id LIMIT 1`, await classId(w, '8B'));

    const twin = await post(w, 'meera', `/coordinator/students/${inA[0].id}/rename`, { name: inA[1].name.toUpperCase() });
    expect(twin.status).toBe(400);
    expect(twin.body.error).toContain('8A already has a student called');
    expect(await nameOf(w, inA[0].id)).not.toBe(inA[1].name.toUpperCase());

    expect((await post(w, 'meera', `/coordinator/students/${inB[0].id}/rename`, { name: inA[1].name })).status).toBe(200);
  });

  it('shows the new name on the invite of a student who has not joined', async () => {
    const w = await school();
    const { id, code } = (await w.rows<{ id: number; code: string }>(
      `SELECT s.id, i.code FROM students s JOIN invites i ON i.student_id = s.id AND i.used_at IS NULL AND i.revoked_at IS NULL WHERE s.user_id IS NULL ORDER BY s.id LIMIT 1`))[0];
    expect((await post(w, 'meera', `/coordinator/students/${id}/rename`, { name: 'Ishaan Verghese' })).status).toBe(200);
    const [card] = await w.say('stranger', `/start ${code}`);
    expect(card.text).toContain('You are joining as:\nIshaan Verghese, class');
  });
});

describe('the coordinator corrects a teacher’s name', () => {
  it('renames every section of a teacher together, so the Both button, the phone’s chosen teacher and the students’ lists follow', async () => {
    const w = await school();
    await w.env.DB.prepare(`UPDATE users SET acting_as = 'teacher:Farah Khan' WHERE tg_id = ?`).bind(PEOPLE.farah.id).run();
    expect((await get(w, 'farah', '/me')).body.teachers).toMatchObject([{ name: 'Farah Khan', both: { subject: 'English' } }]);

    const r = await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Farah Khan', '8B')}/rename`, { name: 'Farah  Khanna' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ ok: true, name: 'Farah Khanna', changed: true });

    // Both of her sections, and no row left under the old spelling.
    expect(await w.rows(`SELECT c.name AS section, g.display_name FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.subject = 'English' ORDER BY c.name`))
      .toEqual([{ section: '8A', display_name: 'Farah Khanna' }, { section: '8B', display_name: 'Farah Khanna' }]);
    expect(await count(w, `SELECT COUNT(*) AS n FROM staff WHERE display_name = 'Farah Khan'`)).toBe(0);
    expect(await w.rows(`SELECT acting_as FROM users WHERE tg_id = ?`, PEOPLE.farah.id)).toEqual([{ acting_as: 'teacher:Farah Khanna' }]);

    // She is still one teacher of one subject in two sections: the Both button, and a task for both, still work.
    const me = (await get(w, 'farah', '/me')).body;
    expect(me.teachers).toMatchObject([{ name: 'Farah Khanna', both: { subject: 'English' } }]);
    expect(me.teachers[0].both.classIds).toHaveLength(2);
    const both = await post(w, 'farah', '/teacher/assignments', {
      classIds: me.teachers[0].both.classIds, title: 'The poem', instructions: 'Learn the poem.', dueLocal: '2026-12-18T20:00', requestId: 'rename-both-1',
    });
    expect(both.status, JSON.stringify(both.body)).toBe(200);

    // Students see their English teacher under the new name.
    const record = (await get(w, 'meera', `/coordinator/students/${await studentId(w, 'Aarav Sharma')}/record`)).body;
    expect(JSON.stringify(record)).toContain('Farah Khanna');
    expect(JSON.stringify(record)).not.toContain('Farah Khan"');
    expect(await renamedEvents(w, 'teacher_renamed')).toBe(1);
    expect(w.logs.find((l) => l.event === 'teacher_renamed')).not.toHaveProperty('detail');
    expect(JSON.stringify(w.logs)).not.toContain('Khanna');
    expect(w.problems()).toEqual([]);
  });

  it('does not give a teacher the name of another teacher, the coordinator, or an invite still waiting', async () => {
    const w = await school();
    const anita = await grant(w, 'Anita Rao');
    const added = await post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/teachers`, { name: 'Sunita Verma', subject: 'Art', classIds: [await classId(w, '8A')] });
    expect(added.status, JSON.stringify(added.body)).toBe(200);

    for (const taken of ['Prakash Menon', 'prakash  MENON', 'Meera', 'Sunita Verma']) {
      const r = await post(w, 'meera', `/coordinator/teachers/${anita}/rename`, { name: taken });
      expect(r.status, taken).toBe(400);
      expect(r.body.error, taken).toMatch(/already called/);
    }
    expect(await count(w, `SELECT COUNT(*) AS n FROM staff WHERE display_name = 'Anita Rao'`)).toBeGreaterThan(0);
    // Her own name in other capitals is hers to change.
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/rename`, { name: 'anita rao' })).body).toMatchObject({ name: 'anita rao', changed: true });
  });

  it('renames a teacher who has not joined yet from the invites waiting for them, and the join card says so', async () => {
    const w = await school();
    const added = await post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/teachers`, {
      name: 'Sunita Vermaa', subject: 'Art', classIds: [await classId(w, '8A'), await classId(w, '8B')],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const [first, second] = added.body.invites;

    const r = await post(w, 'meera', `/coordinator/invites/${first.code}/rename`, { name: 'Sunita Verma' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ ok: true, name: 'Sunita Verma', changed: true });
    // Both codes are hers, so both change; nobody else's waiting invite does.
    const waiting = (await people(w)).teacherInvites.map((i: any) => [i.name, i.subject, i.className]);
    expect(waiting.filter(([, subject]: string[]) => subject === 'Art')).toEqual([['Sunita Verma', 'Art', '8A'], ['Sunita Verma', 'Art', '8B']]);
    expect(waiting.filter(([, subject]: string[]) => subject !== 'Art').map(([name]: string[]) => name)).toEqual(['Vikram Das', 'Kavita Joshi', 'Pooja Mishra', 'Pooja Mishra']);
    const [card] = await w.say('stranger', `/start ${second.code}`);
    expect(card.text).toContain('Sunita Verma, teacher of 8A and 8B (Art)');
    expect(await renamedEvents(w, 'teacher_renamed')).toBe(1);
  });

  it('carries the new name into a cover, the question put to a teacher, and a teacher who is inactive', async () => {
    const w = await school();
    const sid = await schoolId(w);
    // Anita is made inactive, so Maths in 8B has nobody; Meera asks Prakash to cover it.
    const anita = await grant(w, 'Anita Rao');
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/inactivate`)).status).toBe(200);
    const asked = await post(w, 'meera', `/coordinator/schools/${sid}/covers`, { classId: await classId(w, '8B'), subject: 'Maths', teacherId: await grant(w, 'Prakash Menon') });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const pending = async () => (await get(w, 'prakash', '/covers/pending')).body.requests as any[];
    expect(await pending()).toMatchObject([{ teacherName: 'Prakash Menon', absent: 'Anita Rao' }]);

    // The one who was asked is renamed: the question still carries him, under the new name.
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Prakash Menon')}/rename`, { name: 'Prakash Menon Nair' })).status).toBe(200);
    expect(await pending()).toMatchObject([{ teacherName: 'Prakash Menon Nair', absent: 'Anita Rao' }]);

    // The one who is away is renamed, from the inactive card: the question says so, and so does her note.
    const away = (await people(w)).inactiveTeachers[0];
    expect(away.name).toBe('Anita Rao');
    const fixed = await post(w, 'meera', `/coordinator/inactive-teachers/${away.key}/rename`, { name: 'Anitha Rao' });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(await pending()).toMatchObject([{ teacherName: 'Prakash Menon Nair', absent: 'Anitha Rao' }]);
    expect((await people(w)).inactiveTeachers[0].name).toBe('Anitha Rao');

    // Prakash accepts; the cover is a note under his name, and renaming him again changes that note too.
    expect((await post(w, 'prakash', `/covers/requests/${(await pending())[0].id}/accept`)).status).toBe(200);
    const flag = async () => (await w.rows<{ value: string }>(`SELECT value FROM settings WHERE key LIKE 'cover:%'`)).map((r) => JSON.parse(r.value).name);
    expect(await flag()).toEqual(['Prakash Menon Nair']);
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Prakash Menon Nair', '8A')}/rename`, { name: 'Prakash M. Nair' })).status).toBe(200);
    expect(await flag()).toEqual(['Prakash M. Nair']);

    // Back at school, she is under the new spelling in her sections.
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${away.key}/activate`)).status).toBe(200);
    expect(await w.rows(`SELECT display_name FROM staff WHERE subject = 'Maths' AND class_id = ? AND role = 'teacher'`, await classId(w, '8B'))).toEqual([{ display_name: 'Anitha Rao' }]);
    expect(w.problems()).toEqual([]);
  });
});

describe('only the coordinator of that person’s school can rename anyone', () => {
  it('refuses the six teachers, a student, and the other school, and changes nothing', async () => {
    const w = await busySchool();
    await w.join('joseph');
    const kid = (await w.rows<{ id: number }>(`SELECT id FROM students WHERE user_id IS NOT NULL ORDER BY id LIMIT 1`))[0].id;
    w.add('kid', { id: 9000 + kid, name: 'Kid', invite: '' });
    const aarav = await studentId(w, 'Aarav Sharma');
    const neha = await studentId(w, 'Neha Verma');
    const joseph = await grant(w, 'Joseph Thomas');
    const anita = await grant(w, 'Anita Rao');
    // A waiting invite and a teacher made inactive, both in Greenfield, to be refused by key and by code.
    await post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/teachers`, { name: 'Sunita Verma', subject: 'Art', classIds: [await classId(w, '8A')] });
    const code = (await w.rows<{ code: string }>(`SELECT code FROM invites WHERE display_name = 'Sunita Verma'`))[0].code;
    const key = `inactive_teacher:00000000-0000-4000-8000-000000000001`;
    await w.env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').bind(key, JSON.stringify({ schoolId: 1, userId: 999, name: 'Zed Teacher', grants: [], on: '2026-12-01T00:00:00.000Z' })).run();

    const everything = async () => JSON.stringify([
      await w.rows('SELECT id, name FROM students ORDER BY id'),
      await w.rows('SELECT id, display_name FROM staff ORDER BY id'),
      await w.rows('SELECT code, display_name FROM invites ORDER BY code'),
      await w.rows(`SELECT key, value FROM settings WHERE key LIKE 'inactive_teacher:%' ORDER BY key`),
    ]);
    const before = await everything();
    const denied = () => count(w, `SELECT COUNT(*) AS n FROM events WHERE type = 'access_denied'`);
    const deniedBefore = await denied();

    const attempts: [string, string][] = [
      [`/coordinator/students/${aarav}/rename`, 'a student of Greenfield'],
      [`/coordinator/teachers/${anita}/rename`, 'a teacher of Greenfield'],
      [`/coordinator/inactive-teachers/${key.split(':')[1]}/rename`, 'an inactive teacher of Greenfield'],
      [`/coordinator/invites/${code}/rename`, 'a waiting invite of Greenfield'],
    ];
    let refused = 0;
    for (const who of [...TEACHERS, 'kid', 'joseph']) {
      for (const [path, what] of attempts) {
        const r = await post(w, who, path, { name: 'Somebody Else' });
        expect(r.status, `${who} renaming ${what}`).toBe(404);
        refused++;
      }
    }
    // The coordinator of Greenfield cannot touch Riverside either, nor an id that is nobody's.
    for (const path of [`/coordinator/students/${neha}/rename`, `/coordinator/teachers/${joseph}/rename`, '/coordinator/students/999999/rename', '/coordinator/teachers/999999/rename']) {
      expect((await post(w, 'meera', path, { name: 'Somebody Else' })).status, path).toBe(404);
      refused++;
    }

    expect(await everything()).toBe(before);
    expect((await denied()) - deniedBefore, 'every refusal is in the log').toBe(refused);
    expect((await post(w, 'meera', '/coordinator/students/abc/rename', { name: 'Somebody Else' })).status).toBe(400);
  });
});

describe('the coordinator corrects her own name', () => {
  it('changes it where she is kept, and a cover question she asked then names her by it', async () => {
    const w = await school();
    const sid = await schoolId(w);
    expect((await get(w, 'meera', `/coordinator/schools/${sid}`)).body.you).toEqual({ name: 'Meera' });

    // She asks Prakash to cover Anita's Maths: the question names who asked.
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`)).status).toBe(200);
    const asked = await post(w, 'meera', `/coordinator/schools/${sid}/covers`, { classId: await classId(w, '8B'), subject: 'Maths', teacherId: await grant(w, 'Prakash Menon') });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const pending = async () => (await get(w, 'prakash', '/covers/pending')).body.requests as any[];
    expect(await pending()).toMatchObject([{ by: 'Meera' }]);

    const r = await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: '  Meera   Joshi ' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ ok: true, name: 'Meera Joshi', changed: true });

    expect((await get(w, 'meera', `/coordinator/schools/${sid}`)).body.you).toEqual({ name: 'Meera Joshi' });
    expect(await w.rows(`SELECT display_name FROM staff WHERE role = 'coordinator'`)).toEqual([{ display_name: 'Meera Joshi' }]);
    expect(await w.rows(`SELECT display_name FROM invites WHERE kind = 'coordinator'`)).toEqual([{ display_name: 'Meera Joshi' }]);
    expect(await pending(), 'the question already on the teacher’s screen').toMatchObject([{ by: 'Meera Joshi' }]);

    expect(await renamedEvents(w, 'coordinator_renamed')).toBe(1);
    expect((await w.rows<{ detail: string }>(`SELECT detail FROM events WHERE type = 'coordinator_renamed'`))[0].detail).toBe('Meera → Meera Joshi');
    expect(w.logs.find((l) => l.event === 'coordinator_renamed')).not.toHaveProperty('detail');
    expect(JSON.stringify(w.logs)).not.toContain('Joshi');
    expect(w.problems()).toEqual([]);
  });

  it('turns away a name that cannot be kept or that someone here has, and lets her change her own capitals', async () => {
    const w = await school();
    const sid = await schoolId(w);
    const events = await renamedEvents(w, 'coordinator_renamed');
    for (const [name, message] of [['', /Write the name/], ['x'.repeat(81), /80 characters/], ['12345', /needs letters/], ['Meera\u0000J', /cannot be used/]] as [string, RegExp][]) {
      const r = await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.body.error).toMatch(message);
    }
    // A teacher, a teacher with the name in other capitals, and an invite still waiting.
    for (const taken of ['Prakash Menon', 'anita  RAO', 'Vikram Das']) {
      const r = await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: taken });
      expect(r.status, taken).toBe(400);
      expect(r.body.error, taken).toMatch(/already called/);
    }
    expect(await w.rows(`SELECT display_name FROM staff WHERE role = 'coordinator'`)).toEqual([{ display_name: 'Meera' }]);
    expect(await renamedEvents(w, 'coordinator_renamed')).toBe(events);

    expect((await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: 'MEERA' })).body).toEqual({ ok: true, name: 'MEERA', changed: true });
    expect((await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: ' MEERA ' })).body).toEqual({ ok: true, name: 'MEERA', changed: false });
    expect(await renamedEvents(w, 'coordinator_renamed')).toBe(events + 1);
  });

  it('is hers alone: another coordinator, a teacher persona on her own phone, and the teachers’ names do not move', async () => {
    const w = await school();
    const sid = await schoolId(w);
    // A second coordinator of the same school, and a teacher who joins from Meera's own phone (as in a one-phone demo).
    await createInvite(w.env.DB, { schoolId: sid, kind: 'coordinator', displayName: 'Rekha Iyer' });
    w.add('rekha', { id: 1010, name: 'Rekha', invite: 'Rekha Iyer' });
    await w.join('rekha');
    expect((await post(w, 'meera', `/coordinator/schools/${sid}/teachers`, { name: 'Sunita Verma', subject: 'Art', classIds: [await classId(w, '8A')] })).status).toBe(200);
    w.add('meeraArt', { ...PEOPLE.meera, invite: 'Sunita Verma', class: '8A' });
    await w.join('meeraArt');
    const teachersBefore = JSON.stringify(await w.rows(`SELECT id, display_name FROM staff WHERE role = 'teacher' ORDER BY id`));

    expect((await post(w, 'rekha', `/coordinator/schools/${sid}/my-name`, { name: 'Rekha Iyer Nair' })).status).toBe(200);
    expect((await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: 'Meera Joshi' })).status).toBe(200);
    expect(await w.rows(`SELECT u.tg_id AS tg, g.display_name FROM staff g JOIN users u ON u.id = g.user_id WHERE g.role = 'coordinator' ORDER BY u.tg_id`))
      .toEqual([{ tg: PEOPLE.meera.id, display_name: 'Meera Joshi' }, { tg: 1010, display_name: 'Rekha Iyer Nair' }]);
    expect(JSON.stringify(await w.rows(`SELECT id, display_name FROM staff WHERE role = 'teacher' ORDER BY id`)), 'no teacher changed').toBe(teachersBefore);
    // Each is now a name the other cannot take.
    expect((await post(w, 'meera', `/coordinator/schools/${sid}/my-name`, { name: 'rekha iyer nair' })).status).toBe(400);
    // And a teacher cannot be renamed to a coordinator's name.
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/rename`, { name: 'Meera Joshi' })).status).toBe(400);
  });

  it('is refused for everyone who is not her: the six teachers, a student, another school, and a school that is not hers', async () => {
    const w = await busySchool();
    await w.join('joseph');
    const kid = (await w.rows<{ id: number }>(`SELECT id FROM students WHERE user_id IS NOT NULL ORDER BY id LIMIT 1`))[0].id;
    w.add('kid', { id: 9000 + kid, name: 'Kid', invite: '' });
    const sid = await schoolId(w);
    const riverside = await schoolId(w, RIVER);
    const names = async () => JSON.stringify(await w.rows(`SELECT school_id, user_id, role, display_name FROM staff ORDER BY id`));
    const before = await names();
    const deniedBefore = await count(w, `SELECT COUNT(*) AS n FROM events WHERE type = 'access_denied'`);

    let refused = 0;
    for (const who of [...TEACHERS, 'kid', 'joseph']) {
      expect((await post(w, who, `/coordinator/schools/${sid}/my-name`, { name: 'Somebody Else' })).status, who).toBe(404);
      refused++;
    }
    // The coordinator of Greenfield is nobody at Riverside, and an id that is nobody's school is the same answer.
    for (const id of [riverside, 999999]) {
      expect((await post(w, 'meera', `/coordinator/schools/${id}/my-name`, { name: 'Somebody Else' })).status, `school ${id}`).toBe(404);
      refused++;
    }
    expect(await names()).toBe(before);
    expect((await count(w, `SELECT COUNT(*) AS n FROM events WHERE type = 'access_denied'`)) - deniedBefore, 'every refusal is in the log').toBe(refused);
    expect((await post(w, 'meera', '/coordinator/schools/abc/my-name', { name: 'Somebody Else' })).status).toBe(400);
  });
});
