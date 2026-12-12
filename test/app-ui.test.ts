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
import { busySchool, TEACHERS } from './helpers/busy-school';
import { MONDAY_10AM, type World } from './helpers/harness';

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
