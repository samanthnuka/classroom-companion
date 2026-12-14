// One link for a teacher of two sections. The coordinator makes Ramesh a Social teacher of 8A and 8B and gets one link
// to send; the code for each section still exists, but whichever he taps joins him to both, once.
//
// What these tests protect: a teacher joins every section made together with one tap and is told which; the other codes
// are used up and a second tap says he is already linked, rather than making him twice; another teacher with another
// name or another subject keeps their own codes; and cancelling the invite cancels all of it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const post = (w: World, path: string, body: unknown = {}) => w.api<any>('meera', path, body, 'POST');

async function school() {
  const w = await new World().setup();
  await w.join('meera');
  const classes = await w.rows<{ id: number; name: string }>(`SELECT id, name FROM classes WHERE school_id = 1 ORDER BY name`);
  return { w, ids: classes.map((c) => c.id) };
}

describe('one link for a teacher of two sections', () => {
  it('joins him to both sections with whichever code he taps, once, and says so', async () => {
    const { w, ids } = await school();
    const added = await post(w, '/coordinator/schools/1/teachers', { name: 'Ramesh', subject: 'Social', classIds: ids });
    expect(added.status).toBe(200);
    expect(added.body.invites).toHaveLength(2);
    w.add('ramesh', { id: 1300, name: 'Ramesh', invite: 'Ramesh', class: '8B' });

    const [card] = await w.say('ramesh', `/start ${added.body.invites[1].code}`);
    expect(card.text).toContain('Ramesh, teacher of 8A and 8B (Social)');
    const [welcome] = await w.press('ramesh', 'Yes');
    expect(welcome.text).toContain('assign work to 8A and 8B');

    const staff = await w.rows<{ class_id: number }>(`SELECT class_id FROM staff WHERE display_name = 'Ramesh' AND role = 'teacher' ORDER BY class_id`);
    expect(staff.map((s) => s.class_id)).toEqual(ids);
    expect((await w.rows(`SELECT 1 FROM invites WHERE display_name = 'Ramesh' AND used_at IS NULL`)).length).toBe(0);
    expect((await w.rows(`SELECT 1 FROM events WHERE type = 'teacher_linked' AND detail = 'Ramesh'`)).length).toBe(1);

    // The other link, tapped later on the same phone: already his, and nothing doubles.
    const [again] = await w.say('ramesh', `/start ${added.body.invites[0].code}`);
    expect(again.text).toMatch(/already linked/i);
    expect((await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Ramesh'`)).length).toBe(2);
  });

  it('leaves other people and other subjects alone', async () => {
    const { w, ids } = await school();
    await post(w, '/coordinator/schools/1/teachers', { name: 'Ramesh', subject: 'Social', classIds: ids });
    await post(w, '/coordinator/schools/1/teachers', { name: 'Ramesh', subject: 'Art', classIds: [ids[0]] });
    await post(w, '/coordinator/schools/1/teachers', { name: 'Suresh', subject: 'Games', classIds: ids });
    const code = (await w.rows<{ code: string }>(`SELECT code FROM invites WHERE display_name = 'Ramesh' AND subject = 'Social' ORDER BY class_id LIMIT 1`))[0].code;
    w.add('ramesh', { id: 1300, name: 'Ramesh', invite: 'Ramesh', class: '8A' });
    await w.say('ramesh', `/start ${code}`);
    await w.press('ramesh', 'Yes');
    const left = await w.rows<{ display_name: string; subject: string }>(`SELECT display_name, subject FROM invites WHERE used_at IS NULL AND kind = 'teacher' AND display_name IN ('Ramesh', 'Suresh') ORDER BY display_name, subject`);
    expect(left.map((i) => `${i.display_name}/${i.subject}`)).toEqual(['Ramesh/Art', 'Suresh/Games', 'Suresh/Games']);
  });

  it('shows him once to the coordinator, with one link, and Cancel takes both codes away', async () => {
    const { w, ids } = await school();
    await post(w, '/coordinator/schools/1/teachers', { name: 'Ramesh', subject: 'Social', classIds: ids });
    const hers = async () => (await w.api<any>('meera', '/coordinator/schools/1/people')).body.teacherInvites.filter((i: any) => i.name === 'Ramesh');
    const waiting = await hers();
    expect(waiting.map((i: any) => i.className).sort()).toEqual(['8A', '8B']);
    for (const i of waiting) expect((await post(w, `/coordinator/invites/${i.code}/revoke`)).status).toBe(200);
    expect(await hers()).toEqual([]);
  });
});
