// A school in which every kind of student exists, for the tests that check what a number counts against the list behind it.
import { expect } from 'vitest';
import { PEOPLE, World } from './harness';

export const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

/** The six teachers of the pilot and the eight places they teach: each section has Maths, Science, English and Hindi. */
export const TEACHERS = ['anita', 'prakash', 'vikram', 'kavita', 'farah', 'pooja'];

/**
 * Greenfield with every student who is not a multiple of seven joined, and two tasks in each subject of each section.
 * Each copy is then set to one of eight situations, and which one depends on the student and the task, so most
 * students have a mixture (done in one subject, stuck in another, handed in in a third).
 */
export async function busySchool() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  w.add('kavita', { id: 1007, name: 'Kavita', invite: 'Kavita Joshi' });
  w.add('pooja', { id: 1008, name: 'Pooja', invite: 'Pooja Mishra', class: '8B' });
  w.add('pooja8a', { id: 1008, name: 'Pooja', invite: 'Pooja Mishra', class: '8A' });
  w.add('farah8a', { ...PEOPLE.farah, class: '8A' });
  for (const who of ['meera', 'anita', 'prakash', 'vikram', 'kavita', 'farah', 'farah8a', 'pooja', 'pooja8a']) await w.join(who);
  const run = (sql: string, ...params: unknown[]) => w.env.DB.prepare(sql).bind(...params).run();
  await run(`INSERT INTO users (tg_id, chat_id, created_at) SELECT 9000 + id, 9000 + id, 'x' FROM students WHERE school_id = 1 AND user_id IS NULL AND id % 7 <> 0`);
  await run(`UPDATE students SET user_id = (SELECT id FROM users WHERE tg_id = 9000 + students.id) WHERE school_id = 1 AND user_id IS NULL AND id % 7 <> 0`);

  const classId = async (name: string) => (await w.rows<{ id: number }>(`SELECT id FROM classes WHERE name = ? AND school_id = 1`, name))[0].id;
  let n = 0;
  const task = async (who: string, section: string, title: string) => {
    const r = await w.api<any>(who, '/teacher/assignments', {
      classId: await classId(section), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `busy-task-${++n}`,
    }, 'POST');
    expect(r.status, `${who} ${section} ${title}: ${JSON.stringify(r.body)}`).toBe(200);
  };
  await task('anita', '8B', 'Fractions'); await task('anita', '8B', 'Decimals');
  await task('prakash', '8A', 'Algebra'); await task('prakash', '8A', 'Geometry');
  await task('vikram', '8A', 'Plants'); await task('vikram', '8A', 'Light');
  await task('kavita', '8B', 'Cells'); await task('kavita', '8B', 'Forces');
  await task('farah', '8A', 'Story'); await task('farah', '8B', 'Poem');
  await task('pooja', '8A', 'Vyakaran'); await task('pooja', '8B', 'Nibandh');

  await run(
    `UPDATE work SET
       status = CASE (student_id + assignment_id) % 8 WHEN 0 THEN 'completed' WHEN 1 THEN 'submitted' WHEN 2 THEN 'blocked' WHEN 3 THEN 'in_progress'
                  WHEN 6 THEN 'needs_revision' WHEN 7 THEN 'completed' ELSE 'assigned' END,
       delivered_at = CASE WHEN (student_id + assignment_id) % 8 = 5 THEN NULL ELSE ?1 END,
       seen_at = CASE WHEN (student_id + assignment_id) % 8 IN (0,1,2,3,6,7) THEN ?1 END,
       submitted_at = CASE WHEN (student_id + assignment_id) % 8 = 1 THEN ?2 END,
       blocked_at = CASE WHEN (student_id + assignment_id) % 8 = 2 THEN ?2 END
     WHERE student_id IN (SELECT id FROM students WHERE user_id IS NOT NULL)`,
    ago(30), ago(3),
  );
  return w;
}
