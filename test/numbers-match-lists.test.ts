// Every number on a screen opens the people it counts.
//
// A teacher's home screen has four numbers, each a button; the Students screen has filters with counts; the
// coordinator has class cards with counts and a list of every student in the school. This file drives a school in
// which every kind of student exists (stuck, redo, handed in, silent, on track, not joined) and checks, for every
// teacher and every section, that a number and the list behind it are the same people. It exists because a tile
// once said "1 on track" over an empty list.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busySchool, TEACHERS } from './helpers/busy-school';
import { MONDAY_10AM, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const get = (w: World, who: string, path: string) => w.api<any>(who, path);
const ids = (xs: { studentId: number }[]) => xs.map((x) => x.studentId).sort((a, b) => a - b);

describe('a teacher: every tile and filter opens the people it counts', () => {
  for (const who of TEACHERS) {
    it(`${who}: the home numbers, the lists behind them and the Students filters are the same people, in every section`, async () => {
      const w = await busySchool();
      const roster: any[] = (await get(w, who, '/teacher/students')).body.classes;
      expect(roster.length).toBeGreaterThan(0);

      // The whole of what they teach, and then each section on its own (the home screen shows one section at a time).
      const views = [{ label: 'all sections', query: '', classes: roster }, ...roster.map((c) => ({ label: `section ${c.className}`, query: `&class=${c.classId}`, classes: [c] }))];
      for (const v of views) {
        const today = (await get(w, who, `/teacher/today?peek=1${v.query}`)).body;
        const students: any[] = v.classes.flatMap((c) => c.students);
        const at = `${who}, ${v.label}`;

        // To talk to: the tile, the cards and the Students filter.
        expect(today.needsYou.length, at).toBe(students.filter((s) => s.state === 'talk').length);
        expect(ids(today.needsYou), at).toEqual(ids(students.filter((s) => s.state === 'talk')));
        // On track: the tile, the list and the filter; and nobody in it has work waiting for a check.
        expect(today.onTrack, at).toBe(today.students.onTrack.length);
        expect(ids(today.students.onTrack), at).toEqual(ids(students.filter((s) => s.state === 'ontrack')));
        expect(students.filter((s) => s.state === 'ontrack').every((s) => s.toReview === 0), at).toBe(true);
        // Not joined yet.
        expect(today.notJoined.length, at).toBe(students.filter((s) => s.state === 'notjoined').length);
        expect(ids(today.students.notJoined), at).toEqual(ids(students.filter((s) => s.state === 'notjoined')));
        // To review: the tile counts pieces of work, the list groups them by student, the filter counts those students.
        const reviewers = [...new Set<number>(today.toReview.map((r: any) => r.studentId))].sort((a, b) => a - b);
        expect(reviewers, at).toEqual(ids(students.filter((s) => s.toReview > 0)));
        expect(today.toReview.length, at).toBe(students.reduce((sum, s) => sum + s.toReview, 0));
        // No reply yet.
        expect(ids(today.students.noReply), at).toEqual(ids(students.filter((s) => s.quiet)));
        // Each student is named by exactly one thing, and the filters add up.
        const named = ['talk', 'review', 'quiet', 'ontrack', 'notjoined', 'new'].map((state) => students.filter((s) => s.state === state).length);
        expect(named.reduce((a, b) => a + b, 0), at).toBe(students.length);
      }
    });
  }

  it('really has every kind of student in it (the checks above are not empty)', async () => {
    const w = await busySchool();
    const all = (await get(w, 'farah', '/teacher/students')).body.classes.flatMap((c: any) => c.students);
    expect((await get(w, 'farah', '/teacher/students')).body.classes.map((c: any) => c.className)).toEqual(['8A', '8B']);
    const maths = (await get(w, 'anita', '/teacher/students')).body.classes[0].students;
    const count = (state: string) => all.filter((s: any) => s.state === state).length;
    for (const state of ['talk', 'review', 'ontrack', 'notjoined']) expect(count(state), state).toBeGreaterThan(0);
    expect(all.filter((s: any) => s.quiet).length).toBeGreaterThan(0);
    // Someone who is stuck in one task and has handed in another is named by the first and still listed under "to review".
    expect(maths.filter((s: any) => s.toReview > 0 && s.state === 'talk').length, 'handed in work while also stuck').toBeGreaterThan(0);
  });
});

describe('the coordinator: class cards, the Students list and a teacher’s view are counted from the same people', () => {
  it('counts each class card from the list it opens, and lists every student A to Z', async () => {
    const w = await busySchool();
    const overview = (await get(w, 'meera', '/coordinator/schools/1')).body;
    const list = (await get(w, 'meera', '/coordinator/schools/1/students')).body;

    // A to Z, everyone once, each with a section.
    const names: string[] = list.students.map((s: any) => s.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(new Set(list.students.map((s: any) => s.studentId)).size).toBe(list.students.length);
    expect(list.students.every((s: any) => s.className && s.grade && s.section)).toBe(true);
    expect(list.sections.map((x: any) => [x.name, x.grade, x.section])).toEqual(expect.arrayContaining([['8A', '8', 'A'], ['8B', '8', 'B']]));
    expect(list.sections.reduce((n: number, x: any) => n + x.students, 0)).toBe(list.students.length);

    for (const c of overview.classes) {
      const of = list.students.filter((s: any) => s.classId === c.classId);
      expect(c.states, c.name).toEqual({
        students: of.length,
        joined: of.filter((s: any) => s.linked).length,
        talk: of.filter((s: any) => s.state === 'talk').length,
        review: of.filter((s: any) => s.toReview > 0).length,
        quiet: of.filter((s: any) => s.quiet).length,
        ontrack: of.filter((s: any) => s.state === 'ontrack').length,
        notjoined: of.filter((s: any) => s.state === 'notjoined').length,
      });
      // The section drill-down she can open from the card is the same people with the same verdicts.
      const drill = (await get(w, 'meera', `/coordinator/classes/${c.classId}/students`)).body.students;
      expect(drill.map((s: any) => [s.studentId, s.state, s.toReview, s.quiet]).sort(), c.name)
        .toEqual(of.map((s: any) => [s.studentId, s.state, s.toReview, s.quiet]).sort());
    }
  });

  it('narrows to one subject: every number is then that subject’s', async () => {
    const w = await busySchool();
    const maths = (await get(w, 'meera', '/coordinator/schools/1/students?subject=Maths')).body;
    expect(maths.subjects).toEqual(['English', 'Hindi', 'Maths', 'Science']);
    // Two Maths tasks in each section, and nothing else counted.
    expect(maths.students.every((s: any) => s.total === 2)).toBe(true);
    const all = (await get(w, 'meera', '/coordinator/schools/1/students')).body.students;
    expect(all.every((s: any) => s.total === 6)).toBe(true); // two Maths, two Science, one English, one Hindi
    // The same students either way, in the same order.
    expect(maths.students.map((s: any) => s.studentId)).toEqual(all.map((s: any) => s.studentId));
  });

  it('counts each of a teacher’s sections, as the coordinator sees that teacher’s list', async () => {
    const w = await busySchool();
    for (const name of ['Anita Rao', 'Prakash Menon', 'Vikram Das', 'Kavita Joshi', 'Farah Khan', 'Pooja Mishra']) {
      const staffId = (await w.rows<{ id: number }>(`SELECT id FROM staff WHERE display_name = ? AND role = 'teacher' ORDER BY id`, name))[0].id;
      const overview = (await get(w, 'meera', `/coordinator/teachers/${staffId}/overview`)).body;
      expect(Object.keys(overview.states).length, name).toBeGreaterThan(0);
      for (const [classId, counts] of Object.entries<any>(overview.states)) {
        const rows = (await get(w, 'meera', `/teacher/students?as=${staffId}&class=${classId}`)).body.classes[0].students;
        expect(counts, `${name} ${classId}`).toEqual({
          students: rows.length,
          joined: rows.filter((s: any) => s.linked).length,
          talk: rows.filter((s: any) => s.state === 'talk').length,
          review: rows.filter((s: any) => s.toReview > 0).length,
          quiet: rows.filter((s: any) => s.quiet).length,
          ontrack: rows.filter((s: any) => s.state === 'ontrack').length,
          notjoined: rows.filter((s: any) => s.state === 'notjoined').length,
        });
      }
      // The four tiles on the teacher’s overview are their own home numbers.
      const home = (await get(w, 'meera', `/teacher/today?as=${staffId}&peek=1`)).body;
      expect(overview.triage.onTrack).toBe(home.onTrack);
      expect(overview.triage.needsYou.length).toBe(home.needsYou.length);
    }
  });

  it('keeps another school’s students out of the list, and out of a teacher’s', async () => {
    const w = await busySchool();
    const river = (await w.rows<{ id: number }>(`SELECT id FROM schools WHERE name = 'Riverside High School'`))[0].id;
    expect((await get(w, 'meera', `/coordinator/schools/${river}/students`)).status).toBe(404);
    expect((await get(w, 'anita', '/coordinator/schools/1/students')).status).toBe(404);
    expect((await get(w, 'aarav', '/coordinator/schools/1/students')).status).toBe(404);
    const list = (await get(w, 'meera', '/coordinator/schools/1/students')).body.students;
    const outside = await w.rows<{ id: number }>(`SELECT id FROM students WHERE school_id <> 1`);
    const seen = new Set(list.map((s: any) => s.studentId));
    expect(outside.some((s) => seen.has(s.id))).toBe(false);
  });
});

describe('a student’s record, as the coordinator reads it', () => {
  it('lists every subject with who teaches it and the student’s numbers in it', async () => {
    const w = await busySchool();
    const list = (await get(w, 'meera', '/coordinator/schools/1/students')).body.students;
    const kid = list.find((s: any) => s.className === '8B' && s.linked);
    expect(kid, 'a joined student of 8B').toBeTruthy();
    const record = (await get(w, 'meera', `/coordinator/students/${kid.studentId}/record`)).body;

    const subjects = record.bySubject.map((x: any) => [x.subject, x.teacher]);
    expect(subjects).toEqual([['English', 'Farah Khan'], ['Hindi', 'Pooja Mishra'], ['Maths', 'Anita Rao'], ['Science', 'Kavita Joshi']]);
    // The lines add up to the student’s whole record.
    const add = (key: string) => record.bySubject.reduce((n: number, x: any) => n + x[key], 0);
    for (const key of ['total', 'done', 'toReview', 'working', 'stuck', 'overdue']) expect(add(key), key).toBe(record.summary[key]);
    expect(add('total')).toBe(kid.total);
    // Narrowing the record to a subject keeps the subjects list whole, so she can pick another.
    const english = (await get(w, 'meera', `/coordinator/students/${kid.studentId}/record?subject=English`)).body;
    expect(english.bySubject).toEqual(record.bySubject);
    expect(english.summary.total).toBe(record.bySubject.find((x: any) => x.subject === 'English').total);
  });

  it('is the coordinator’s alone: a teacher’s record carries no subject breakdown', async () => {
    const w = await busySchool();
    const list = (await get(w, 'anita', '/teacher/students')).body.classes[0].students;
    const kid = list.find((s: any) => s.total > 0);
    const record = (await get(w, 'anita', `/teacher/students/${kid.studentId}/record`)).body;
    expect(record.bySubject).toEqual([]);
  });
});
