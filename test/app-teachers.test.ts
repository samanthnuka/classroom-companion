// The Mini App lists every teacher a phone holds and shows one at a time. The header it sends
// ("x-teacher") only ever narrows what the account already has; it cannot add anything.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const SECTIONS = { 'Anita Rao': ['8B'], 'Farah Khan': ['8A', '8B'], 'Pooja Mishra': ['8A', '8B'] } as const;

/** One phone holding these teachers, each opening an invite for every section they teach. */
async function phone(...teachers: (keyof typeof SECTIONS)[]) {
  const w = await new World().setup();
  for (const name of teachers) {
    for (const cls of SECTIONS[name]) {
      const key = `${name}-${cls}`;
      w.add(key, { id: 1500, name: 'Shared', invite: name, class: cls });
      await w.join(key);
    }
  }
  w.add('staff', { id: 1500, name: 'Shared', invite: '' });
  return w;
}

const as = (name: string) => ({ 'x-teacher': encodeURIComponent(name) });
const ALL = as('*');
type Cls = { classId: number; className: string };
type Task = { id: number; title: string; subject: string | null };

const classes = async (w: World, who: string, headers?: Record<string, string>) =>
  (await w.api<{ classes: Cls[] }>(who, '/teacher/classes', undefined, 'GET', headers)).body.classes;
const classId = async (w: World, name: string) => (await classes(w, 'staff', ALL)).find((c) => c.className === name)!.classId;
const create = (w: World, who: string, headers: Record<string, string>, cls: number, title: string) =>
  w.api<{ assignmentId?: number; error?: string }>(who, '/teacher/assignments',
    { classId: cls, title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `req-${title.replaceAll(' ', '-')}` }, 'POST', headers);
const subjectOf = (w: World, id: number) => w.rows<{ subject: string | null }>(`SELECT subject FROM assignments WHERE id = ?`, id).then((r) => r[0].subject);

describe('the app lists each teacher on a phone', () => {
  it('names every teacher with subject and sections, whatever the chat is set to', async () => {
    const w = await phone('Pooja Mishra', 'Anita Rao', 'Farah Khan');
    const { body } = await w.api<any>('staff', '/me');
    expect(body.teachers.map((t: { name: string }) => t.name)).toEqual(['Anita Rao', 'Farah Khan', 'Pooja Mishra']);
    expect(body.teachers[0]).toMatchObject({ subjects: 'Maths', classes: [{ className: '8B' }] });
    expect(body.teachers[1]).toMatchObject({ subjects: 'English', classes: [{ className: '8A' }, { className: '8B' }] });
    expect(body.teachers[2]).toMatchObject({ subjects: 'Hindi', classes: [{ className: '8A' }, { className: '8B' }] });
    expect(body.actingAs).not.toMatch(/^teacher:/); // the merged chat: nobody in particular

    // /switch in the chat changes where the app starts, not who the app may list.
    await w.say('staff', '/switch');
    await w.press('staff', 'Only Anita Rao');
    const after = (await w.api<any>('staff', '/me')).body;
    expect(after.actingAs).toBe('teacher:Anita Rao');
    expect(after.teachers.map((t: { name: string }) => t.name)).toEqual(['Anita Rao', 'Farah Khan', 'Pooja Mishra']);
  });

  it('lists one teacher for a phone that holds one', async () => {
    const w = await phone('Anita Rao');
    const { body } = await w.api<any>('staff', '/me');
    expect(body.teachers).toHaveLength(1);
    expect(body.teachers[0]).toMatchObject({ name: 'Anita Rao', subjects: 'Maths' });
  });
});

describe('the app shows one teacher at a time', () => {
  it('lists the sections of the teacher on screen, or all of them', async () => {
    const w = await phone('Anita Rao', 'Farah Khan');
    const names = async (headers?: Record<string, string>) => (await classes(w, 'staff', headers)).map((c) => c.className).sort();
    expect(await names(as('Anita Rao'))).toEqual(['8B']);
    expect(await names(as('Farah Khan'))).toEqual(['8A', '8B']);
    expect(await names(ALL)).toEqual(['8A', '8B']);
    expect(await names()).toEqual(['8A', '8B']); // no header: the chat decides, and it is not narrowed
  });

  it('with no header the chat\'s "Only <teacher>" still decides, as before', async () => {
    const w = await phone('Anita Rao', 'Farah Khan');
    await w.say('staff', '/switch');
    await w.press('staff', 'Only Anita Rao');
    expect((await classes(w, 'staff')).map((c) => c.className)).toEqual(['8B']);
    // The app can still ask for the whole picture: it is the same phone.
    expect((await classes(w, 'staff', ALL)).map((c) => c.className).sort()).toEqual(['8A', '8B']);
  });

  it('a task made from the app carries the subject of the teacher on screen', async () => {
    const w = await phone('Anita Rao', 'Farah Khan');
    const b8 = await classId(w, '8B');
    const anita = await create(w, 'staff', as('Anita Rao'), b8, 'Exercise five');
    const farah = await create(w, 'staff', as('Farah Khan'), b8, 'Learn the poem');
    expect(anita.status).toBe(200);
    expect(farah.status).toBe(200);
    expect(await subjectOf(w, anita.body.assignmentId!)).toBe('Maths');
    expect(await subjectOf(w, farah.body.assignmentId!)).toBe('English');
  });

  it('refuses to guess the teacher when the view holds two of them for that class', async () => {
    const w = await phone('Anita Rao', 'Farah Khan', 'Pooja Mishra');
    const before = await w.rows(`SELECT id FROM assignments`);
    for (const name of ['8A', '8B']) {
      const res = await create(w, 'staff', ALL, await classId(w, name), `Task for ${name}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Choose the teacher');
    }
    expect(await w.rows(`SELECT id FROM assignments`)).toHaveLength(before.length);
  });

  it('lists only the tasks of the teacher on screen, and opens only theirs', async () => {
    const w = await phone('Anita Rao', 'Farah Khan', 'Pooja Mishra');
    const b8 = await classId(w, '8B');
    const anita = (await create(w, 'staff', as('Anita Rao'), b8, 'Exercise five')).body.assignmentId!;
    const farah = (await create(w, 'staff', as('Farah Khan'), b8, 'Learn the poem')).body.assignmentId!;
    const titles = async (headers: Record<string, string>) =>
      (await w.api<{ assignments: Task[] }>('staff', '/teacher/assignments', undefined, 'GET', headers)).body.assignments.map((a) => a.title).sort();

    expect(await titles(as('Anita Rao'))).toEqual(['Exercise five']);
    expect(await titles(as('Farah Khan'))).toEqual(['Learn the poem']);
    expect(await titles(as('Pooja Mishra'))).toEqual([]); // Hindi has nothing yet
    expect(await titles(ALL)).toEqual(['Exercise five', 'Learn the poem']);

    const open = (headers: Record<string, string>, id: number) => w.api('staff', `/teacher/assignments/${id}`, undefined, 'GET', headers);
    expect((await open(as('Farah Khan'), farah)).status).toBe(200);
    expect((await open(as('Pooja Mishra'), farah)).status).toBe(404);
    expect((await open(as('Farah Khan'), anita)).status).toBe(404);
    expect((await open(ALL, anita)).status).toBe(200);
  });
});

describe('the header cannot add anything', () => {
  it('a name the account does not hold shows nothing, and cannot make a task', async () => {
    const w = await phone('Anita Rao', 'Farah Khan');
    const b8 = await classId(w, '8B');
    for (const name of ['Pooja Mishra', 'Nobody', '', 'x'.repeat(300)]) {
      expect(await classes(w, 'staff', as(name))).toEqual([]);
      expect((await create(w, 'staff', as(name), b8, 'Sneaky task')).status).toBe(404);
    }
    // A header that is not valid URL-encoding is just another unknown name.
    expect(await classes(w, 'staff', { 'x-teacher': '%E0%A4%A' })).toEqual([]);
    expect(await w.rows(`SELECT id FROM assignments WHERE title = 'Sneaky task'`)).toHaveLength(0);
  });

  it('another phone cannot borrow a teacher by naming them', async () => {
    const w = await phone('Farah Khan');
    w.add('anita', { id: 1002, name: 'Anita', invite: 'Anita Rao' });
    await w.join('anita');
    expect(await classes(w, 'anita', as('Farah Khan'))).toEqual([]);
    expect((await classes(w, 'anita', as('Anita Rao'))).map((c) => c.className)).toEqual(['8B']);
    expect((await w.api<any>('anita', '/me', undefined, 'GET', as('Farah Khan'))).body.teachers.map((t: { name: string }) => t.name)).toEqual(['Anita Rao']);
  });

  it('naming a teacher narrows away coordinator powers; "*" keeps them', async () => {
    const w = await new World().setup();
    await w.join('meera');
    const { body } = await w.api<any>('meera', '/me');
    const school = body.coordinator[0].schoolId;
    expect((await w.api('meera', `/coordinator/schools/${school}`, undefined, 'GET', ALL)).status).toBe(200);
    expect((await w.api('meera', `/coordinator/schools/${school}`, undefined, 'GET', as('Anita Rao'))).status).toBe(404);
  });

  it('students are not affected by the header the app sends', async () => {
    const w = await new World().setup();
    await w.join('aarav');
    const id = (await w.api<any>('aarav', '/me')).body.students[0].studentId;
    expect((await w.api('aarav', `/student/${id}/work`, undefined, 'GET', ALL)).status).toBe(200);
  });
});
