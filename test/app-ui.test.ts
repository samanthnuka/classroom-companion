// The Mini App, clicked through the way a person does it: a fake page, a Telegram that says who is opening it, and
// `fetch` wired straight into the Worker and its database. For every teacher and section, for the coordinator and for
// students, it taps every tile, chip and tab and checks that the number on the button is the number of people (or
// tasks) on the screen it opens. A tile once said "1 on track" over an empty list; the checks of numbers against lists
// in numbers-match-lists.test.ts are on the API, and these are on what the page draws.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { CASES } from '../src/llm/golden';
import { busySchool, TEACHERS } from './helpers/busy-school';
import { MONDAY_10AM, PEOPLE, type World } from './helpers/harness';

const BODY = readFileSync(join(import.meta.dirname, '../public/index.html'), 'utf8')
  .replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '').replace(/<script[\s\S]*?<\/script>/g, '');
const SOURCE = readFileSync(join(import.meta.dirname, '../public/app.js'), 'utf8');

// The project's types are the Worker's, and the page is happy-dom's: the two do not share a DOM type, so the page is untyped here.
// (The test runner's own happy-dom mode cannot load the database helper, so the page is made by hand and handed to the app as globals.)
type El = any;
let win: any;
const document = new Proxy({}, { get: (_, key) => win.document[key] }) as any;
const window = new Proxy({}, { get: (_, key) => win[key] }) as any;

let inflight = 0;
let problems: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MONDAY_10AM);
  problems = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => { problems.push(`console.error: ${args.map(String).join(' ')}`); });
});
afterEach(async () => {
  await win?.happyDOM?.close();
  win = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- the page ---
const $$ = (selector: string, root: El = document): El[] => [...root.querySelectorAll(selector)];
const text = (el: El) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const view = () => document.getElementById('view')!;
const click = (el: El, what = 'a button') => { if (!el) throw new Error(`There is no ${what} to tap.\n${text(view()).slice(0, 300)}`); el.click(); };
const find = (selector: string, label: string, root: El = document) => $$(selector, root).find((el) => text(el) === label || text(el).startsWith(`${label} `));
const num = (s: string): number => Number(/\d+/.exec(s)?.[0] ?? NaN);

/** Wait until nothing is being fetched and the page has had a moment to draw what came back. */
async function idle() {
  for (let quiet = 0; quiet < 3;) {
    await new Promise((resolve) => setTimeout(resolve, 4));
    quiet = inflight === 0 ? quiet + 1 : 0;
  }
}

/** What the page looks up by name, as a browser's global scope gives it. */
const PAGE_GLOBALS = ['window', 'document', 'navigator', 'location', 'history', 'matchMedia', 'Node', 'File', 'Notification'] as const;

/** Open the Mini App as this person. */
async function mount(w: World, who: string) {
  await win?.happyDOM?.close();
  vi.unstubAllGlobals();
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    // The Worker's own call to the model is the harness's to answer (its fake model); the page itself may only ask for /api/.
    if (url.endsWith('/chat/completions')) return (w as any).fetch(input, init);
    if (!url.startsWith('/api/')) throw new Error(`The page asked for ${url}`);
    inflight++;
    try { return await app.request(url, init, w.env); } finally { inflight--; }
  });
  win = new Window({ url: 'https://classroom-companion.test/', width: 390, height: 844 });
  win.document.body.innerHTML = BODY;
  win.Telegram = { WebApp: { initData: w.initData(who), ready() {}, expand() {} } };
  win.matchMedia = () => ({ matches: false, addEventListener() {} });
  for (const key of PAGE_GLOBALS) if (key !== 'window' && key !== 'document') vi.stubGlobal(key, win[key] ?? undefined);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', win.document);
  vi.stubGlobal('setInterval', () => 0);
  new Function(SOURCE)();
  await idle();
}

const goTab = async (key: string) => { click(document.querySelector(`#tabs button[data-tab="${key}"]`), `${key} tab`); await idle(); };
const goBack = async () => { click($$('#view button').find((b) => text(b) === '← Back'), 'Back link'); await idle(); };
const tab = () => document.querySelector('#tabs button.on')?.getAttribute('data-tab');
const noJunk = (at: string) => expect(text(view()), at).not.toMatch(/\b(null|undefined|NaN)\b|\[object/);

describe('the page itself', () => {
  it('opens as each kind of person without an error', async () => {
    const w = await busySchool();
    await mount(w, 'anita');
    expect(text(view())).toMatch(/Good (morning|afternoon|evening|)|Hello/);
    expect($$('#tabs button').map((b) => b.dataset.tab)).toEqual(['today', 'alerts', 'tasks', 'students', 'activity']);
    await mount(w, 'meera');
    expect($$('#tabs button').map((b) => b.dataset.tab)).toEqual(['classes', 'teachers', 'students', 'alerts', 'people', 'health']);
    expect(problems).toEqual([]);
  });
});

// ---------------------------------------------------------------- teachers ---
describe('a teacher: the number on every tile is the number of people on the screen it opens', () => {
  for (const who of TEACHERS) {
    it(`${who}: home tiles, the lists behind them, and the Students filters`, async () => {
      const w = await busySchool();
      await mount(w, who);

      const sectionChips = () => $$('#view .hero .seg button');
      const sections = sectionChips().map(text);
      /** What each section's home screen says, to compare with the Students tab afterwards. */
      const home: Record<string, Record<string, number>> = {};
      const reviewers: Record<string, number> = {};

      for (const section of sections.length ? sections : ['']) {
        if (section) { click(sectionChips().find((b) => text(b) === section), `section ${section}`); await idle(); }
        const tiles = (): Record<string, number> => Object.fromEntries($$('.tiles .tile').map((t) => [text(t.querySelector('div > span')), num(text(t.querySelector('b')))] as [string, number]));
        const numbers = tiles();
        expect(Object.keys(numbers), `${who} ${section}`).toEqual(['to talk to', 'to review', 'on track', 'not joined yet']);
        home[section] = numbers;
        noJunk(`${who} ${section} home`);

        for (const [label, n] of Object.entries(numbers)) {
          const at = `${who} ${section}: "${n} ${label}"`;
          click($$('.tiles .tile.tap').find((t) => text(t.querySelector('div > span')) === label), `${label} tile`);
          await idle();
          const hero = text(view().querySelector('.hero p'));
          noJunk(at);
          if (label === 'to talk to') {
            expect($$('.stack > .card.person', view()), at).toHaveLength(n);
          } else if (label === 'to review') {
            const m = /^(\d+) pieces? of work from (\d+) students?/.exec(hero);
            if (n) {
              expect(m, `${at}: the list says how many pieces and students (${hero})`).toBeTruthy();
              expect(Number(m![1]), at).toBe(n);
              expect($$('.stack > .card.person', view()), at).toHaveLength(Number(m![2]));
              reviewers[section] = Number(m![2]);
            } else {
              expect($$('.stack > .card.person', view()), at).toHaveLength(0);
              reviewers[section] = 0;
            }
          } else {
            expect($$('.sgrid .stile', view()), at).toHaveLength(n);
          }
          if (!n) expect(text(view()), at).toMatch(/Nobody|Nothing|Everyone/);
          await goBack();
        }
      }

      // The Students tab: each filter says how many, and shows exactly that many.
      await goTab('students');
      const studentSections = () => $$('#view .hero .seg:not(.filters) button');
      const studentNames = studentSections().map(text);
      expect(studentNames, `${who} has the same sections on both screens`).toEqual(sections);
      for (const section of studentNames.length ? studentNames : ['']) {
        if (section) { click(studentSections().find((b) => text(b) === section), `section ${section}`); await idle(); }
        const chips = $$('#view .seg.filters button').map((b) => [text(b).replace(/\s*\d+$/, ''), num(text(b)), b] as const);
        expect(chips.length, `${who} ${section}`).toBeGreaterThan(1);
        const byName = Object.fromEntries(chips.map(([name, n]) => [name, n]));
        for (const [name, n, button] of chips) {
          click(button, `${name} filter`);
          // A tap redraws in place; the chip row is rebuilt, so find the chip again by name from here on.
          expect($$('#view .sgrid .stile'), `${who} ${section}: filter "${name}" says ${n}`).toHaveLength(n);
          noJunk(`${who} ${section} ${name}`);
        }
        click(find('#view .seg.filters button', 'All'), 'All filter');
        // The home screen's numbers are the Students tab's.
        const today = home[section];
        expect(byName['Talk to'] ?? 0, `${who} ${section}: to talk to`).toBe(today['to talk to']);
        expect(byName['On track'] ?? 0, `${who} ${section}: on track`).toBe(today['on track']);
        expect(byName['Not joined'] ?? 0, `${who} ${section}: not joined`).toBe(today['not joined yet']);
        expect(byName['To review'] ?? 0, `${who} ${section}: students to review`).toBe(reviewers[section]);
      }
      expect(problems).toEqual([]);
    });
  }
});

// ------------------------------------------------------------- the coordinator ---
describe('the coordinator: class cards, the Students tab and a student’s record', () => {
  it('opens exactly the people a class card counts', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    expect(tab()).toBe('classes');
    const cards = $$('#view .card').filter((c) => c.querySelector('button.chip.pick'));
    expect(cards.length).toBeGreaterThanOrEqual(2);
    const names = cards.map((c) => /\b8[A-Z]\b/.exec(text(c.querySelector('h3')))?.[0]);
    expect(names).toEqual(expect.arrayContaining(['8A', '8B']));

    for (const name of names) {
      const chipsOf = () => $$('button.chip.pick', $$('#view .card').find((c) => c.querySelector('button.chip.pick') && text(c.querySelector('h3')).includes(name!))!);
      for (const label of chipsOf().map(text)) {
        const n = num(label);
        const at = `class ${name}: "${label}"`;
        click(chipsOf().find((c) => text(c) === label), label);
        await idle();
        expect(tab(), at).toBe('students');
        const tiles = $$('#view .sgrid .stile');
        expect(tiles, at).toHaveLength(n);
        expect(tiles.every((t) => text(t).includes(`Class ${name}`)), `${at}: only that section's students`).toBe(true);
        noJunk(at);
        await goTab('classes');
      }
    }
    expect(problems).toEqual([]);
  });

  it('lists every student A to Z with filters that match their counts', async () => {
    const w = await busySchool();
    const everyone: any[] = (await w.api('meera', '/coordinator/schools/1/students')).body.students;
    await mount(w, 'meera');
    await goTab('students');

    // Everyone, in alphabetical order, with a letter heading, and the section on each. The list pages by 60.
    const names = () => $$('#view .sgrid .stile .sname').map(text);
    expect(names()).toHaveLength(Math.min(60, everyone.length));
    if (everyone.length > 60) {
      click($$('#view .actions button').find((b) => /^Show \d+ more$/.test(text(b))), 'the "Show more" button');
      await idle();
    }
    expect(names()).toHaveLength(everyone.length);
    expect(names()).toEqual(everyone.map((s) => s.name));
    expect(names()).toEqual([...names()].sort((a, b) => a.localeCompare(b)));
    const letters = $$('#view .sgrid .letter').map(text);
    expect(letters).toEqual([...new Set(everyone.map((s) => s.name[0].toUpperCase()))]);
    expect($$('#view .sgrid .stile').every((t) => /Class 8[AB]/.test(text(t)))).toBe(true);

    // The filter rows: one grade only, so no Class row; Section, Subject, Show and Order.
    const rows = () => $$('#view .pickrow').map((r) => text(r.querySelector('.pick-label')));
    expect(rows()).toEqual(['Section', 'Subject', 'Show', 'Order']);
    const pick = async (row: string, label: string) => {
      const r = $$('#view .pickrow').find((x) => text(x.querySelector('.pick-label')) === row)!;
      click($$('button', r).find((b) => text(b) === label || text(b).startsWith(`${label} `)), `${row}: ${label}`);
      await idle();
    };

    // A section: only its students, and the Show counts are that section's.
    await pick('Section', '8B');
    const inB = everyone.filter((s) => s.className === '8B');
    expect(names()).toEqual(inB.map((s) => s.name));
    const rowButtons = (row: string) => $$('button', $$('#view .pickrow').find((x) => text(x.querySelector('.pick-label')) === row)).map(text);
    expect(rowButtons('Show')[0]).toBe(`All ${inB.length}`);

    // Every Show chip says how many, and shows that many (one section at a time, then the whole school).
    for (const section of ['8B', 'All']) {
      await pick('Section', section);
      const labels = rowButtons('Show');
      expect(labels.length, section).toBeGreaterThan(2);
      for (const label of labels) {
        await pick('Show', label);
        expect($$('#view .sgrid .stile'), `${section}: ${label}`).toHaveLength(Math.min(60, num(label)));
      }
      await pick('Show', 'All');
    }

    // A subject: every number is that subject's (two Maths tasks each).
    await pick('Subject', 'Maths');
    expect($$('#view .sgrid .stile').map((t) => text(t)).filter((t) => /\d+ of \d+ done/.test(t)).every((t) => /of 2 done/.test(t))).toBe(true);
    await pick('Subject', 'Every subject');

    // A name.
    const search = view().querySelector('input[type="search"]');
    search.value = 'aar';
    search.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(names().length).toBeGreaterThan(0);
    expect(names().every((n) => /aar/i.test(n))).toBe(true);
    search.value = '';
    search.dispatchEvent(new win.Event('input', { bubbles: true }));

    // Most in need first: the first student named is one to talk to.
    await pick('Order', 'Needs attention first');
    expect(text($$('#view .sgrid .stile')[0].querySelector('.quick .chip'))).toBe('Talk to');
    expect($$('#view .sgrid .letter')).toHaveLength(0);
    noJunk('students tab');
    expect(problems).toEqual([]);
  });

  it('keeps the cursor in the search box while she types a whole name, one letter at a time', async () => {
    const w = await busySchool();
    const everyone: any[] = (await w.api('meera', '/coordinator/schools/1/students')).body.students;
    const wanted: string = everyone.find((s) => s.name.includes(' ')).name;
    await mount(w, 'meera');
    await goTab('students');
    const names = () => $$('#view .sgrid .stile .sname').map(text);
    const search = view().querySelector('input[type="search"]');
    search.focus();
    expect(document.activeElement).toBe(search);

    // A keyboard sends one letter at a time. If the list is drawn by taking the box out of the page and putting it back,
    // the cursor is lost and she has to tap the box again for every letter.
    for (let i = 1; i <= wanted.length; i++) {
      const typed = wanted.slice(0, i);
      search.value = typed;
      search.dispatchEvent(new win.Event('input', { bubbles: true }));
      expect(document.activeElement, `after "${typed}": the cursor is still in the box`).toBe(search);
      expect(view().querySelector('input[type="search"]'), `after "${typed}": it is the same box`).toBe(search);
      expect(names().every((n) => n.toLowerCase().includes(typed.trim().toLowerCase())), `after "${typed}": only names that match`).toBe(true);
    }
    expect(names()).toContain(wanted);

    // Choosing another filter redraws the page, and what she typed stays.
    const order = $$('#view .pickrow').find((r) => text(r.querySelector('.pick-label')) === 'Order');
    click($$('button', order).find((b) => text(b) === 'Needs attention first'), 'Needs attention first');
    await idle();
    expect(view().querySelector('input[type="search"]').value).toBe(wanted);
    expect(names()).toContain(wanted);

    // Tapping the box again and clearing it brings everyone back, and she can go on typing.
    const box = view().querySelector('input[type="search"]');
    box.focus();
    box.value = '';
    box.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(names()).toHaveLength(Math.min(60, everyone.length));
    expect(document.activeElement).toBe(box);
    noJunk('students search');
    expect(problems).toEqual([]);
  });

  it('opens a student: each subject with its teacher, and the tasks of one subject when tapped', async () => {
    const w = await busySchool();
    const kid: any = (await w.api('meera', '/coordinator/schools/1/students')).body.students.find((s: any) => s.className === '8B' && s.linked);
    await mount(w, 'meera');
    await goTab('students');
    click($$('#view .sgrid .stile').find((t) => text(t.querySelector('.sname')) === kid.name), kid.name);
    await idle();

    const rows = $$('#view .subject-row');
    expect(rows.map((r) => text(r.querySelector('.who')))).toEqual(['English', 'Hindi', 'Maths', 'Science']);
    expect(rows.map((r) => text(r))).toEqual([
      expect.stringContaining('Farah Khan'), expect.stringContaining('Pooja Mishra'), expect.stringContaining('Anita Rao'), expect.stringContaining('Kavita Joshi'),
    ]);
    const tasks = () => $$('#view details.work');
    expect(tasks()).toHaveLength(kid.total);

    click(rows[2], 'the Maths row'); // Maths
    await idle();
    expect($$('#view .subject-row')[2].getAttribute('aria-pressed')).toBe('true');
    expect(tasks()).toHaveLength(2);
    expect(tasks().every((t) => text(t).includes('Maths'))).toBe(true);

    click($$('#view .subject-row')[2], 'the Maths row again');
    await idle();
    expect(tasks()).toHaveLength(kid.total);
    noJunk('student record');
    await goBack();
    expect(tab()).toBe('students');
    expect(problems).toEqual([]);
  });

  it('opens a teacher: each section card counts the students its filter shows', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    await goTab('teachers');
    const cards = () => $$('#view .card').filter((c) => text(c).includes('Farah Khan'));
    expect(cards().length).toBeGreaterThan(0);
    click(cards()[0], 'the card of Farah Khan');
    await idle();

    const cardOf = (name: string) => $$('#view .card').find((c) => c.querySelector('button.chip.pick') && text(c.querySelector('h3')) === `Class ${name}`);
    const sectionNames = $$('#view .card').filter((c) => c.querySelector('button.chip.pick')).map((c) => text(c.querySelector('h3')).replace(/^Class /, ''));
    expect(sectionNames.sort()).toEqual(['8A', '8B']);
    for (const name of sectionNames) {
      for (const label of $$('button.chip.pick', cardOf(name)).map(text)) {
        const at = `Farah, ${name}: "${label}"`;
        click($$('button.chip.pick', cardOf(name)).find((b) => text(b) === label), label);
        await idle();
        expect($$('#view .sgrid .stile'), at).toHaveLength(num(label));
        noJunk(at);
        await goBack();
      }
    }
    expect(problems).toEqual([]);
  });
});

// ------------------------------------------------- the coordinator's Health tab ---
describe('the coordinator: Health → Check language understanding', () => {
  const card = () => $$('#view .card').find((c) => text(c).startsWith('How well does the live AI read'));
  const press = async () => { click(find('button', 'Check language understanding', card()), 'the check button'); await idle(); };

  it('says so and stops after the first five when the AI does not answer at all', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    await goTab('health');
    w.model = () => ({ httpStatus: 503 });
    const before = w.modelCalls.length;
    await press();
    expect(text(card())).toContain('The AI is not answering');
    expect(text(card())).not.toContain('✘');
    // Five messages, each tried twice. Going on through all 89 would be 178 refused calls and 178 failures in the log.
    expect(w.modelCalls.length - before).toBeLessThanOrEqual(10);
    expect(problems).toEqual([]);
  });

  it('keeps what it scored when the AI stops partway', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    await goTab('health');
    let answered = 0;
    w.model = () => (answered++ < 5 ? { intent: 'other', confidence: 0.2 } : { httpStatus: 503 });
    await press();
    expect(text(card())).toMatch(/\d of 5 passed before the AI stopped answering/);
    expect(text(card())).toContain('The AI is not answering');
    expect(text(card())).toContain('✘'); // what the first five got wrong is still listed
    expect(problems).toEqual([]);
  });

  it('goes through the whole set when the AI answers, even wrongly', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    await goTab('health');
    w.model = () => ({ intent: 'other', confidence: 0.2 });
    const before = w.modelCalls.length;
    await press();
    expect(text(card())).toContain(`of ${CASES.length} passed`);
    expect(text(card())).not.toContain('still running');
    expect(text(card())).not.toContain('The AI is not answering');
    expect(w.modelCalls.length - before).toBeGreaterThanOrEqual(CASES.length); // a reply that does not fit is asked for again
    expect(problems).toEqual([]);
  });
});

// ---------------------------------------------------------------- students ---
describe('a student: the number on a subject is the number of things in it', () => {
  it('shows the same count on the tile, in the subject, and in "My work"', async () => {
    const w = await busySchool();
    const linked: { id: number }[] = await w.rows(`SELECT id FROM students WHERE user_id IS NOT NULL ORDER BY id LIMIT 8`);
    for (const { id } of linked) w.add(`kid${id}`, { id: 9000 + id, name: 'Kid', invite: '' });

    for (const { id } of linked) {
      await mount(w, `kid${id}`);
      const at = `student ${id}`;
      expect($$('#tabs button').map((b) => b.dataset.tab), at).toEqual(['subjects', 'todo', 'done', 'alerts']);
      const tiles = $$('#view .subject');
      expect(tiles.length, at).toBeGreaterThan(0);
      let open = 0;
      for (const label of tiles.map((t) => text(t.querySelector('.s-name')))) {
        const tile = $$('#view .subject').find((t) => text(t.querySelector('.s-name')) === label)!;
        const n = /^(\d+) things? to do/.exec(text(tile.querySelector('.s-status')))?.[1];
        open += Number(n ?? 0);
        click(tile, label);
        await idle();
        noJunk(`${at} ${label}`);
        const listAfter = (title: string) => { const t = $$('#view .section-title').find((x) => text(x).startsWith(title)); return t ? $$('.card.work', t.nextElementSibling).length : 0; };
        expect(listAfter('✏️ To do'), `${at}: ${label} has ${n ?? 0} to do`).toBe(Number(n ?? 0));
        const waits = /^(\d+) waiting for your teacher/.exec(text(tile.querySelector('.s-status')))?.[1];
        if (waits) expect(listAfter('📨 Sent, waiting'), `${at}: ${label} has ${waits} waiting`).toBe(Number(waits));
        await goBack();
      }
      // "My work" lists the same things, all subjects together.
      await goTab('todo');
      const todo = text($$('#view .hero p')[0]);
      expect(num(todo) || 0, `${at}: "${todo}"`).toBe(open);
      expect(problems, at).toEqual([]);
    }
  });
});

// ------------------------------------------------------- who can add and invite ---
/** Words and buttons that add a student or hand over an invite. A teacher's screens must have none of them. */
const INVITE_CONTROLS = /invite code|invite link|add students?|add & create|create invites?|roster|reset link|new code/i;

describe('a teacher has no add-student or invite control on any screen', () => {
  for (const who of TEACHERS) {
    it(`${who}: Today, the lists, the Students tab, and the record of a student who has not joined`, async () => {
      const w = await busySchool();
      // Some students have blocked the bot: their card on the "Talk to" list used to carry a "Get invite link" button.
      await w.env.DB.prepare(`UPDATE users SET reachable = 0 WHERE id IN (SELECT user_id FROM students WHERE user_id IS NOT NULL AND id % 7 = 3)`).run();
      await mount(w, who);
      const noControls = (at: string) => {
        expect(text(view()), at).not.toMatch(INVITE_CONTROLS);
        expect($$('#view button, #view a').map(text).filter((t) => INVITE_CONTROLS.test(t)), at).toEqual([]);
        expect(view().querySelector('details.fold'), `${at}: no folded roster section`).toBeNull();
        // Correcting a name is the coordinator's alone.
        expect($$('#view button').map(text).filter((t) => /^rename$/i.test(t)), `${at}: a Rename button`).toEqual([]);
      };

      const sectionChips = () => $$('#view .hero .seg button');
      const sections = sectionChips().map(text);
      let blockedCards = 0;
      for (const section of sections.length ? sections : ['']) {
        if (section) { click(sectionChips().find((b) => text(b) === section), `section ${section}`); await idle(); }
        noControls(`${who} ${section} today`);
        for (const label of ['to talk to', 'to review', 'on track', 'not joined yet']) {
          click($$('.tiles .tile.tap').find((t) => text(t.querySelector('div > span')) === label), `${label} tile`);
          await idle();
          noControls(`${who} ${section} ${label}`);
          blockedCards += $$('.stack > .card.person', view()).filter((c) => /has blocked the bot/.test(text(c))).length;
          await goBack();
        }
      }
      expect(blockedCards, `${who}: a card for a student who blocked the bot was checked`).toBeGreaterThan(0);

      // The Students tab: the roster section that held the add form and the invite links is gone, and the joined count is still right.
      await goTab('students');
      const studentSections = () => $$('#view .hero .seg:not(.filters) button');
      const classes: any[] = (await w.api<any>(who, '/teacher/classes')).body.classes;
      let waiting = '';
      for (const section of studentSections().length ? studentSections().map(text) : ['']) {
        if (section) { click(studentSections().find((b) => text(b) === section), `section ${section}`); await idle(); }
        const c = classes.find((x) => !section || x.className === section)!;
        const joined = c.students.filter((s: any) => s.linked).length;
        expect(text(view().querySelector('.hero .chips')), `${who} ${section}`).toContain(`${joined} of ${c.students.length} joined`);
        expect(c.students.length - joined, `${who} ${section} has students who have not joined`).toBeGreaterThan(0);
        noControls(`${who} ${section} students`);
        click(find('#view .seg.filters button', 'Not joined'), 'Not joined filter');
        expect($$('#view .sgrid .stile'), `${who} ${section}: the Not joined filter`).toHaveLength(c.students.length - joined);
        noControls(`${who} ${section} not joined`);
        waiting = text($$('#view .sgrid .stile')[0].querySelector('.sname')); // the last section's is the one still on screen
      }

      // The record of someone who has not joined says so, and has no invite to hand over.
      click($$('#view .sgrid .stile').find((t) => text(t.querySelector('.sname')) === waiting), waiting);
      await idle();
      expect(text(view()), `${who}: ${waiting}`).toContain('Not joined yet');
      noControls(`${who} record of ${waiting}`);
      expect(problems).toEqual([]);
    });
  }
});

describe('the coordinator keeps the add-student and invite controls', () => {
  it('Manage class has the add form and a link per student who has not joined; their record has the invite', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    click($$('#view button').find((b) => text(b) === 'Manage class'), 'Manage class');
    await idle();
    expect(text(view())).toMatch(/Add & create invites/);
    expect($$('#view button').map(text).filter((t) => t === 'Copy invite link').length, 'a link for each who has not joined').toBeGreaterThan(0);
    expect(text(view())).toContain('Invite a teacher');

    // A student who has not joined: the record shows the code and a link to copy.
    await goBack();
    await goTab('students');
    const waiting: any = (await w.api<any>('meera', '/coordinator/schools/1/students')).body.students.find((s: any) => !s.linked);
    click($$('#view .sgrid .stile').find((t) => text(t.querySelector('.sname')) === waiting.name), waiting.name);
    await idle();
    expect(text(view())).toMatch(/Invite code\s*CC-/);
    expect($$('#view button').map(text)).toContain('Copy invite link');
    expect(problems).toEqual([]);
  });
});

// ------------------------------------------------------------------ names ---
// The coordinator corrects a spelling from the screens she already uses. (The server side, and who is refused, is in rename.test.ts;
// what is checked here is that each screen offers it, sends what was typed, and draws the new name.)
describe('the coordinator corrects a name from the page', () => {
  const field = () => document.querySelector('#view input[aria-label="Name as it should be"]');
  const typeInto = (el: El, value: string) => { el.value = value; el.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const toastText = () => text(document.getElementById('toast'));
  const save = async () => { click($$('#view button').find((b) => text(b) === 'Save name'), 'Save name'); await idle(); };
  const students = async (w: World) => (await w.api<any>('meera', '/coordinator/schools/1/students')).body.students as { studentId: number; name: string; linked: boolean }[];
  const peopleTeachers = async () => { await goTab('people'); click($$('#view .seg button').find((b) => text(b) === 'Teachers'), 'Teachers'); await idle(); };
  /** A button on a teacher's card draws the whole tab again from the server. */
  const tap = async (label: string, root: El, selector = 'button') => { click(find(selector, label, root), label); await idle(); };
  /** On a phone that holds teachers as well, the app opens on a teacher: pick the coordinator in the role list. */
  const asCoordinator = async () => {
    const list = document.querySelector('select.pill-select');
    list.value = 'coordinator:1';
    list.dispatchEvent(new win.Event('change', { bubbles: true }));
    await idle();
  };
  const teacherCard = (name: string) => $$('#view .card').find((c) => text(c.querySelector('.who')) === name);
  const dbName = async (w: World, id: number) => (await w.rows<{ name: string }>('SELECT name FROM students WHERE id = ?', id))[0].name;

  it('People → Students → Manage → Rename: the list, the record and the database all say the new name', async () => {
    const w = await busySchool();
    const kid = (await students(w))[3];
    await mount(w, 'meera');
    await goTab('people');

    const search = view().querySelector('input[type="search"]');
    typeInto(search, kid.name);
    const row = () => $$('#view .prow').find((r) => text(r.querySelector('.rosterrow .grow')).startsWith(kid.name))!;
    click(find('button', 'Manage', row()), 'Manage');
    click(find('.panel button', 'Rename', row()), 'Rename');
    expect(field()?.value, 'the field starts as the name now').toBe(kid.name);
    expect(text(row())).toContain('keep the old spelling');

    // Nothing typed, or nothing changed: a word of help, and nothing is sent.
    typeInto(field(), '   ');
    await save();
    expect(toastText()).toBe('Write the name first.');
    typeInto(field(), `  ${kid.name} `);
    await save();
    expect(toastText()).toContain('already');
    // The server's own words when it turns a name away (here a name that is not a name).
    typeInto(field(), '12345');
    await save();
    expect(toastText()).toBe('A name needs letters in it.');
    expect(await dbName(w, kid.studentId)).toBe(kid.name);

    typeInto(field(), `${kid.name}a`);
    await save();
    expect(toastText()).toBe(`Now ${kid.name}a`);
    expect(await dbName(w, kid.studentId)).toBe(`${kid.name}a`);
    typeInto(view().querySelector('input[type="search"]'), `${kid.name}a`);
    expect(text(view()), 'the list shows the new spelling').toContain(`${kid.name}a`);
    expect($$('#view .prow .rosterrow .grow').map((r) => text(r.firstChild as El)), 'and not the old one').not.toContain(kid.name);
    noJunk('people after a rename');
    expect(problems).toEqual([]);
  });

  it('the record of a student: Rename in About, in place; the history says it was corrected, also when it was read before', async () => {
    const w = await busySchool();
    const kid = (await students(w)).find((s) => s.linked)!;
    await mount(w, 'meera');
    await goTab('students');
    click($$('#view .sgrid .stile').find((t) => text(t.querySelector('.sname')) === kid.name), kid.name);
    await idle();
    expect(text(view().querySelector('.hero h2'))).toBe(kid.name);
    const rename = async (to: string) => {
      click($$('#view button').find((b) => text(b) === 'Rename'), 'Rename');
      typeInto(field(), to);
      await save();
    };
    const showing = async (label: string) => { click($$('#view .seg button').find((b) => text(b) === label), label); await idle(); };

    // The history is read first, so the page already holds it when the name changes.
    await showing('Everything they did');
    expect(text(view())).not.toContain('Name corrected');
    await showing('Tasks');

    click($$('#view button').find((b) => text(b) === 'Rename'), 'Rename');
    expect(field()?.value).toBe(kid.name);
    // Cancel closes it without sending anything.
    click($$('#view button').find((b) => text(b) === 'Cancel'), 'Cancel');
    expect(field()).toBeNull();
    expect(await dbName(w, kid.studentId)).toBe(kid.name);

    await rename(`${kid.name}n`);
    expect(await dbName(w, kid.studentId)).toBe(`${kid.name}n`);
    expect(text(view().querySelector('.hero h2')), 'the heading changed without opening the record again').toBe(`${kid.name}n`);
    expect(field(), 'the form is closed').toBeNull();
    expect($$('#view button').map(text), 'and Rename is back').toContain('Rename');

    await showing('Everything they did');
    expect(text(view()), 'the history read before holds the new line too').toContain(`${kid.name} → ${kid.name}n`);
    // Read while she is on it: a second correction shows at once.
    await rename(kid.name);
    expect(text(view())).toContain(`${kid.name}n → ${kid.name}`);
    expect((text(view()).match(/Name corrected/g) ?? []).length).toBe(2);
    noJunk('record after a rename');
    expect(problems).toEqual([]);
  });

  it('People → Teachers: an active teacher, with the Both button still working; the role list on a one-phone demo follows', async () => {
    const w = await busySchool();
    // Two more teachers join from the coordinator's own phone, as in a one-phone demo: the role list names each.
    for (const [name, subject, section] of [['Sunita Vermaa', 'Art', '8A'], ['Rohit Nair', 'Games', '8B']]) {
      const classId = (await w.rows<{ id: number }>('SELECT id FROM classes WHERE name = ? AND school_id = 1', section))[0].id;
      expect((await w.api<any>('meera', '/coordinator/schools/1/teachers', { name, subject, classIds: [classId] }, 'POST')).status).toBe(200);
    }
    w.add('meeraArt', { ...PEOPLE.meera, invite: 'Sunita Vermaa', class: '8A' });
    w.add('meeraGames', { ...PEOPLE.meera, invite: 'Rohit Nair', class: '8B' });
    await w.join('meeraArt');
    await w.join('meeraGames');
    await mount(w, 'meera');
    const options = () => $$('select.pill-select option').map(text);
    expect(options().filter((o) => /Sunita|Rohit/.test(o))).toEqual(['Rohit Nair (Games · 8B)', 'Sunita Vermaa (Art · 8A)']);
    await asCoordinator();

    await peopleTeachers();
    await tap('Manage', teacherCard('Sunita Vermaa'));
    await tap('Rename', teacherCard('Sunita Vermaa'), '.panel button');
    expect(field()?.value).toBe('Sunita Vermaa');
    typeInto(field(), 'Prakash Menon');
    await save();
    expect(toastText(), 'a name another teacher has').toMatch(/already called Prakash Menon/);
    typeInto(field(), 'Sunita Verma');
    await save();
    expect(toastText()).toBe('Now Sunita Verma');
    expect(teacherCard('Sunita Verma')).toBeTruthy();
    expect(teacherCard('Sunita Vermaa')).toBeUndefined();
    expect(options().filter((o) => /Sunita|Rohit/.test(o)), 'the role list, without opening the app again').toEqual(['Rohit Nair (Games · 8B)', 'Sunita Verma (Art · 8A)']);
    expect((await w.rows('SELECT DISTINCT display_name FROM staff WHERE subject = ?', 'Art'))).toEqual([{ display_name: 'Sunita Verma' }]);

    // Farah has English in both sections: one card, renamed whole, and the Both button on her own phone still knows her.
    await tap('Manage', teacherCard('Farah Khan'));
    await tap('Rename', teacherCard('Farah Khan'), '.panel button');
    expect(text(teacherCard('Farah Khan')!), 'says all her sections change together').toContain('All of Farah’s sections change together');
    typeInto(field(), 'Farah Khanna');
    await save();
    expect(teacherCard('Farah Khanna')).toBeTruthy();
    expect((await w.api<any>('farah', '/me')).body.teachers).toMatchObject([{ name: 'Farah Khanna', both: { subject: 'English' } }]);
    noJunk('teachers after a rename');
    expect(problems).toEqual([]);
  });

  it('People → Settings: the coordinator corrects her own name, and a name someone has is turned away', async () => {
    const w = await busySchool();
    await mount(w, 'meera');
    await goTab('people');
    click($$('#view .seg button').find((b) => text(b) === 'Settings'), 'Settings');
    await idle();
    expect(text(view())).toContain('Your name');
    expect(field()?.value, 'her name as it is now').toBe('Meera');

    typeInto(field(), 'Prakash Menon');
    await save();
    expect(toastText()).toMatch(/already called Prakash Menon/);
    typeInto(field(), 'Meera Joshi');
    await save();
    expect(toastText()).toBe('Now Meera Joshi');
    expect(field()?.value, 'the screen shows the new name').toBe('Meera Joshi');
    expect(await w.rows(`SELECT display_name FROM staff WHERE role = 'coordinator'`)).toEqual([{ display_name: 'Meera Joshi' }]);
    noJunk('settings after a rename');
    expect(problems).toEqual([]);
  });

  it('People → Teachers: a teacher made inactive, and one who has not joined yet', async () => {
    const w = await busySchool();
    const anita = (await w.rows<{ id: number }>(`SELECT id FROM staff WHERE display_name = 'Anita Rao' AND role = 'teacher' ORDER BY id`))[0].id;
    expect((await w.api<any>('meera', `/coordinator/teachers/${anita}/inactivate`, {}, 'POST')).status).toBe(200);
    const classId = (await w.rows<{ id: number }>(`SELECT id FROM classes WHERE name = '8A' AND school_id = 1`))[0].id;
    expect((await w.api<any>('meera', '/coordinator/schools/1/teachers', { name: 'Sunita Vermaa', subject: 'Art', classIds: [classId] }, 'POST')).status).toBe(200);
    await mount(w, 'meera');
    await peopleTeachers();

    // Inactive: a Rename next to Make active, and Make active then brings her back under the new name.
    const away = () => $$('#view .card').find((c) => text(c.querySelector('.who')) === 'Anita Rao' && /Inactive since/.test(text(c)))!;
    await tap('Rename', away());
    typeInto(field(), 'Anitha Rao');
    await save();
    expect(toastText()).toBe('Now Anitha Rao');
    expect($$('#view .card .who').map(text)).toContain('Anitha Rao');
    expect($$('#view .card .who').map(text)).not.toContain('Anita Rao');

    // Not joined yet: a Rename on the invite waiting for them, which changes it for every code they have.
    const waiting = () => $$('#view .prow').find((r) => text(r.firstChild as El) === 'Sunita Vermaa');
    await tap('Rename', waiting());
    expect(field()?.value).toBe('Sunita Vermaa');
    typeInto(field(), 'Sunita Verma');
    await save();
    expect(toastText()).toBe('Now Sunita Verma');
    expect($$('#view .prow').map((r) => text(r.firstChild as El))).toContain('Sunita Verma');
    expect(await w.rows(`SELECT display_name FROM invites WHERE subject = 'Art'`)).toEqual([{ display_name: 'Sunita Verma' }]);

    await tap('Make active', $$('#view .card').find((c) => text(c.querySelector('.who')) === 'Anitha Rao'));
    expect((await w.rows(`SELECT DISTINCT display_name FROM staff WHERE role = 'teacher' AND display_name LIKE 'Anit%'`))).toEqual([{ display_name: 'Anitha Rao' }]);
    noJunk('teachers after renames');
    expect(problems).toEqual([]);
  });
});

describe('the coordinator: a teacher of two sections has one invite', () => {
  it('shows one row and one link for Ramesh, naming both sections, and Cancel takes away both codes', async () => {
    const w = await busySchool();
    const ids = (await w.rows<{ id: number }>(`SELECT id FROM classes WHERE school_id = 1 ORDER BY name`)).map((c) => c.id);
    expect((await w.api<any>('meera', '/coordinator/schools/1/teachers', { name: 'Ramesh', subject: 'Social', classIds: ids }, 'POST')).status).toBe(200);
    await mount(w, 'meera');
    await goTab('people');
    click($$('#view .seg button').find((b) => text(b) === 'Teachers'), 'Teachers');
    await idle();
    const tap = async (label: string, root: El) => { click(find('button', label, root), label); await idle(); };
    const rows = () => $$('#view .prow').filter((r) => text(r.firstChild as El) === 'Ramesh');
    expect(rows()).toHaveLength(1);
    expect(text(rows()[0])).toContain('Social · 8A and 8B');
    expect($$('button', rows()[0]).filter((b) => text(b) === 'Copy invite link')).toHaveLength(1);
    await tap('Cancel', rows()[0]);
    await tap('Tap again to cancel', rows()[0]);
    await idle();
    expect(rows()).toHaveLength(0);
    expect((await w.rows(`SELECT 1 FROM invites WHERE display_name = 'Ramesh' AND revoked_at IS NULL`)).length).toBe(0);
  });
});
