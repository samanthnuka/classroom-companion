// Classroom Companion. Plain JavaScript, no build step.
// All user-supplied text goes into the page with textContent (never innerHTML).

const tg = window.Telegram?.WebApp;
const inTelegram = Boolean(tg?.initData);
tg?.ready?.();
tg?.expand?.();

const params = new URLSearchParams(location.search);
const state = { me: null, hat: null, tab: null, detail: null, trail: [], todayClass: null, showAll: false, alertCount: 0 };
/** Back to the top of a tab: no detail screen, and nothing to go back to. */
const home = () => { state.detail = null; state.trail = []; };

// ------------------------------------------------------------------ theme ---
const colourScheme = window.matchMedia?.('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = inTelegram ? tg.colorScheme === 'dark' : Boolean(colourScheme?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  try { tg?.setHeaderColor?.(dark ? '#0e1020' : '#f3f5fb'); tg?.setBackgroundColor?.(dark ? '#0e1020' : '#f3f5fb'); } catch { /* an older Telegram */ }
}
applyTheme();
tg?.onEvent?.('themeChanged', applyTheme);
colourScheme?.addEventListener?.('change', applyTheme);

// ---------------------------------------------------------------- helpers ---
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}
const $ = (id) => document.getElementById(id);
/** replaceChildren() prints the word "null" for a null or false argument, so every screen fills a box through this. */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
const uid = () => crypto.randomUUID();
const chip = (label, colour = 'grey') => h('span', { class: `chip c-${colour}` }, label);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const emptyState = (emoji, msg) => h('div', { class: 'empty' }, h('span', { class: 'big', 'aria-hidden': 'true' }, emoji), msg);
const skeletons = () => [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })];

const hueOf = (s) => { let n = 7; for (const ch of String(s)) n = (n * 31 + ch.charCodeAt(0)) % 360; return n; };
const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const avatar = (name, size = '') => h('span', { class: `avatar ${size}`, style: `--h:${hueOf(name)}`, 'aria-hidden': 'true' }, initials(name));

const SUBJECTS = [
  [/math|algebra|geometry/i, '📐', 215], [/english|literature/i, '📖', 265], [/hindi|sanskrit|telugu|urdu/i, '🪔', 24],
  [/science|physics|chemistry|biology/i, '🔬', 150], [/social|history|geograph|civics|evs/i, '🌍', 175],
  [/computer|coding/i, '💻', 235], [/art|draw|craft/i, '🎨', 330], [/music|dance/i, '🎵', 300], [/sport|games|physical/i, '⚽', 130],
];
const subjectLook = (subject) => {
  const hit = SUBJECTS.find(([re]) => re.test(subject ?? ''));
  return hit ? { emoji: hit[1], hue: hit[2] } : { emoji: '📝', hue: hueOf(subject ?? 'task') };
};

const greeting = () => { const hour = new Date().getHours(); return hour < 5 ? 'Hello' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'; };

/** "due in 5 h", "due tomorrow", "2 d late": a tone for the chip and the words. */
function dueIn(iso) {
  const hours = (new Date(iso).getTime() - Date.now()) / 3600000;
  if (hours < 0) { const late = -hours; return { tone: 'red', text: late < 1 ? 'due just now' : late < 24 ? `${Math.round(late)} h late` : `${Math.round(late / 24)} d late` }; }
  if (hours < 1) return { tone: 'red', text: 'due within the hour' };
  if (hours < 24) return { tone: 'amber', text: `due in ${Math.round(hours)} h` };
  const days = Math.round(hours / 24);
  return { tone: days <= 2 ? 'blue' : 'grey', text: days === 1 ? 'due tomorrow' : `due in ${days} days` };
}

/** "just now", "5 min ago", "in 3 h", "yesterday", then the date. */
function ago(iso) {
  const t = new Date(iso).getTime();
  const mins = Math.round(Math.abs(Date.now() - t) / 60000);
  const span = mins < 60 ? `${mins} min` : mins < 1440 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} d`;
  if (mins < 1) return 'just now';
  if (t > Date.now()) return `in ${span}`;
  if (mins >= 7 * 1440) return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return mins >= 1440 && mins < 2880 ? 'yesterday' : `${span} ago`;
}
function dayLabel(iso) {
  const d = new Date(iso);
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(d, new Date())) return 'Today';
  if (same(d, new Date(Date.now() - 86400000))) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

/** Who is asking. Inside Telegram it is Telegram's signed data; in a browser tab, the cookie from the sign-in link. */
const authHeaders = () => ({
  ...(inTelegram ? { authorization: `tma ${tg.initData}` } : {}),
  // Only our own page can add this, which is what makes a cookie safe to accept for changes.
  'x-requested-with': 'classroom-companion',
  // Which teacher is on screen ("*" is all of them). The server only ever narrows by it.
  ...(state.hat ? { 'x-teacher': encodeURIComponent(state.hat.startsWith('teacher:') ? state.hat.slice(8) : '*') } : {}),
});

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...authHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Request failed'), { status: res.status });
  return data;
}

/** A button that cannot be double-tapped and reports errors. */
function button(label, onclick, cls = '') {
  const b = h('button', { class: `btn ${cls}`, type: 'button' }, label);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    b.disabled = true;
    try { await onclick(); } catch (err) { toast(err.message); } finally { b.disabled = false; }
  });
  return b;
}
const iconButton = (emoji, label, onclick) => h('button', {
  class: 'icon-btn', type: 'button', title: label, 'aria-label': label,
  onclick: async () => { try { await onclick(); } catch (err) { toast(err.message); } },
}, emoji);

async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('Copied'); }
  catch { toast(value); }
}

// ------------------------------------------------------------------ files ---
// A file is never required. The app sends it first (POST /uploads), gets an id back, and the form that
// follows lists the ids. The file itself stays in Telegram; here it is only fetched back to be shown.
const MAX_FILE_MB = 10;
const MAX_FILES = 5;
const FILE_TYPES = 'image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv';
const sizeText = (n) => (n == null ? '' : n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
const STILL_SENDING = 'Still sending your file. One moment.';

async function uploadFile(file) {
  if (file.size > MAX_FILE_MB * 1048576) throw new Error(`“${file.name}” is over ${MAX_FILE_MB} MB. Send a smaller one, or a photo of it.`);
  const res = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Could not attach that file'), { status: res.status });
  return data.file;
}

/**
 * A "📎 Attach" button with the chosen files listed under it. Files are sent as soon as they are chosen, so
 * a form only has to pass on their ids. Nothing chosen is fine: ids() is then empty and the form still goes.
 */
function attachPicker({ label = '📎 Attach files', hint = 'optional', max = MAX_FILES } = {}) {
  const sent = []; // { id, name, size }
  let sending = 0;
  const list = h('div', { class: 'files' });
  const input = h('input', { type: 'file', multiple: true, accept: FILE_TYPES, hidden: true });
  const paint = () => list.replaceChildren(
    ...sent.map((f) => h('span', { class: 'file-chip' },
      h('span', { class: 'name' }, `${f.kind === 'photo' ? '🖼️' : '📎'} ${f.name}`), h('small', null, sizeText(f.size)),
      h('button', { type: 'button', 'aria-label': `Remove ${f.name}`, onclick: () => { sent.splice(sent.indexOf(f), 1); paint(); } }, '✕'))),
    ...(sending ? [h('span', { class: 'file-chip busy' }, sending === 1 ? 'Sending file…' : `Sending ${sending} files…`)] : []));
  const pick = h('button', { class: 'btn ghost sm', type: 'button', onclick: () => input.click() }, label);
  input.addEventListener('change', async () => {
    const all = [...input.files];
    input.value = ''; // so choosing the same file again still counts
    const chosen = all.slice(0, Math.max(0, max - sent.length - sending));
    if (chosen.length < all.length) toast(`Up to ${max} files at a time.`);
    sending += chosen.length;
    paint();
    for (const file of chosen) {
      try { sent.push(await uploadFile(file)); } catch (err) { toast(err.message); } finally { sending--; paint(); }
    }
  });
  return {
    node: h('div', { class: 'attach' }, h('div', { class: 'attach-row' }, pick, hint ? h('span', { class: 'muted small' }, hint) : null), input, list),
    ids: () => sent.map((f) => f.id),
    busy: () => sending > 0,
  };
}

/** Files that came with a task, a reply or feedback. Tapping one loads it; the server checks who is asking. */
function fileList(files) {
  if (!files?.length) return null;
  return h('div', { class: 'files' }, files.map((f) => {
    const shown = h('div', { class: 'file-shown' });
    const open = button(`${f.kind === 'photo' ? '🖼️' : '📎'} ${f.name}`, async () => {
      const res = await fetch(`/api/attachments/${f.id}/file`, { headers: authHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Could not load the file');
      const blob = await res.blob(); // the server labels only plain images as such, so nothing here can run
      const url = URL.createObjectURL(blob);
      // append() would print the word "null" for a file that is not an image
      shown.append(...[
        blob.type.startsWith('image/') ? h('img', { class: 'preview', src: url, alt: f.name }) : null,
        h('a', { class: 'file-save', href: url, download: f.name }, `Save ${f.name}`)].filter(Boolean));
      open.remove();
    }, 'ghost sm');
    return h('div', { class: 'file-item' }, open, shown);
  }));
}

const STATUS_COLOUR = { assigned: 'grey', acknowledged: 'blue', in_progress: 'blue', blocked: 'red', submitted: 'amber', needs_revision: 'amber', completed: 'green', cancelled: 'grey', excused: 'grey' };
const REASON_COLOUR = { stuck: 'red', stuck_answered: 'blue', question: 'amber', not_received: 'amber', not_linked: 'grey', unreachable: 'grey', overdue: 'red', overdue_silent: 'red', overdue_unseen: 'red', overdue_stuck: 'red', not_seen: 'amber', seen_silent: 'amber', cant_upload: 'blue', redo: 'blue', moved_in: 'blue' };
const EVENT_LABEL = {
  assignment_created: 'Task drafted', assignment_published: 'Task sent', assignment_updated: 'Task changed', assignment_cancelled: 'Task cancelled',
  work_acknowledged: 'Saw it', work_in_progress: 'Working', work_blocked: 'Stuck', stuck_detail: 'Added detail', work_submitted: 'Submitted', work_needs_revision: 'Redo requested',
  work_completed: 'Completed', submission_received: 'Submission received', feedback_sent: 'Feedback sent', feedback_delivered: 'Feedback delivered',
  reminder_sent: 'Reminder sent', flag_question: 'Question', flag_cant_upload: 'Cannot upload', flag_not_received: 'Asked to resend',
  teacher_replied: 'Teacher replied', student_linked: 'Joined', teacher_linked: 'Teacher joined', send_failed: 'Message failed', student_moved: 'Moved class',
  students_added: 'Students added', student_reinvited: 'New invite code', teacher_invited: 'Teacher invited', class_created: 'Class created',
  invite_declined: 'Invite refused (“not me”)',
  student_inactivated: 'Made inactive', student_activated: 'Made active', student_transferred: 'Transferred (TC)', student_deleted: 'Student deleted',
  teacher_replaced: 'Teacher replaced', teacher_inactivated: 'Teacher made inactive', teacher_activated: 'Teacher made active', teacher_deleted: 'Teacher deleted',
  student_renamed: 'Name corrected', teacher_renamed: 'Teacher name corrected',
  cover_approved: 'Cover approved', cover_requested: 'Cover requested', cover_accepted: 'Cover accepted', cover_declined: 'Cover declined', cover_withdrawn: 'Cover request taken back', cover_ended: 'Cover ended', invite_revoked: 'Invite cancelled', work_restored: 'Work back on their list',
  work_excused: 'Closed (left the section)', work_cancelled: 'Task cancelled', work_assigned: 'Task given', work_assigned_again: 'Task given again',
};
function eventDetail(e) {
  if (e.type === 'students_added') return `${e.detail} student${e.detail === '1' ? '' : 's'}`;
  return e.title ?? (e.detail === e.student ? null : e.detail);
}

// ------------------------------------------------------------------ shell ---
/** "Farah Khan (English · 8A + 8B)" */
const teacherLabel = (t) => `${t.name} (${[t.subjects, t.classes.map((c) => c.className).join(' + ')].filter(Boolean).join(' · ')})`;

function hats(me) {
  const teachers = me.teachers ?? [];
  return [
    // A teacher has one entry. Only an account that holds several teachers (a one-phone demo) lists each by name.
    ...(teachers.length > 1
      ? teachers.map((t) => ({ key: `teacher:${t.name}`, label: teacherLabel(t) }))
      : teachers.length ? [{ key: 'teacher:*', label: 'Teacher' }] : []),
    ...me.coordinator.map((c) => ({ key: `coordinator:${c.schoolId}`, label: `Coordinator · ${c.schoolName}` })),
    ...me.students.map((s) => ({ key: `student:${s.studentId}`, label: `${s.name} (student)` })),
  ];
}

const TABS = {
  teacher: [['today', 'Today', '🏠'], ['alerts', 'Alerts', '🔔'], ['tasks', 'Tasks', '📋'], ['students', 'Students', '👥'], ['activity', 'Activity', '🕑']],
  student: [['subjects', 'Subjects', '📚'], ['todo', 'My work', '✏️'], ['done', 'Done', '✅'], ['alerts', 'Alerts', '🔔']],
  coordinator: [['classes', 'Classes', '🏫'], ['teachers', 'Teachers', '🧑‍🏫'], ['students', 'Students', '🧑‍🎓'], ['alerts', 'Alerts', '🔔'], ['people', 'People', '🔑'], ['health', 'Health', '💚']],
};
const role = () => state.hat.split(':')[0];
const hatId = () => Number(state.hat.split(':')[1]);

/** The teacher on screen by name, or null on an account that has just one teacher (all its classes are theirs). */
const shownTeacher = () => (role() === 'teacher' && state.hat !== 'teacher:*' ? state.me.teachers.find((t) => t.name === state.hat.slice(8)) ?? null : null);
/** Their classes: the named teacher's, or every class on a one-teacher account. */
const myClasses = () => shownTeacher()?.classes ?? state.me.teacher;
/** The teacher this screen is for, when there is one: the chosen one, or the only one on the phone. */
const thisTeacher = () => shownTeacher() ?? (state.me.teachers?.length === 1 ? state.me.teachers[0] : null);

function chrome() {
  const me = state.me;
  const list = hats(me);
  const subtitle = {
    teacher: shownTeacher() ? `${shownTeacher().name} · ${[shownTeacher().subjects, shownTeacher().classes.map((c) => c.className).join(' + ')].filter(Boolean).join(' · ')}`
      : me.teacher.map((t) => `${t.className}${t.subject ? ` ${t.subject}` : ''}`).join(' · '),
    student: me.students.find((s) => s.studentId === hatId())?.className ?? '',
    coordinator: me.coordinator.find((c) => c.schoolId === hatId())?.schoolName ?? 'School overview',
  }[role()];

  const option = (x) => h('option', { value: x.key, selected: x.key === state.hat }, x.label);
  const group = (label, kind) => { const own = list.filter((x) => x.key.startsWith(kind)); return own.length ? h('optgroup', { label }, own.map(option)) : null; };
  const switcher = h('select', {
    class: 'pill-select', 'aria-label': 'Who is using the app',
    onchange: (e) => pickHat(e.target.value),
  }, group('Teachers', 'teacher:'), group('Coordinator', 'coordinator:'), group('Students', 'student:'));

  // h() skips null children; replaceChildren() would print the word "null".
  $('header').replaceChildren(
    h('div', { class: 'brandmark', 'aria-hidden': 'true' }, '🎓'),
    h('div', { class: 'titles' }, h('h1', null, 'Classroom Companion'), h('div', { class: 'sub' }, subtitle)),
    h('div', { class: 'tools' },
      list.length > 1 ? switcher : null,
      inTelegram ? iconButton('🖥️', 'Open the full dashboard in your browser', openInBrowser) : null,
      !inTelegram && me.via === 'browser' ? iconButton('⏏️', 'Sign out of this browser', signOut) : null));
  $('tabs').replaceChildren(
    h('div', { class: 'brand' }, h('span', { class: 'brandmark', 'aria-hidden': 'true' }, '🎓'), 'Classroom Companion'),
    ...TABS[role()].map(([key, label, icon]) =>
      h('button', { class: key === state.tab && !state.detail ? 'on' : '', 'data-tab': key, onclick: () => { state.tab = key; home(); state.showAll = false; show(); } },
        h('span', { class: 'ico', 'aria-hidden': 'true' }, icon), label,
        key === 'alerts' && state.alertCount ? h('span', { class: 'num', 'aria-label': `${state.alertCount} alerts` }, badge(state.alertCount)) : null)));
}

/** Someone else on screen: a teacher, the coordinator, or a student. Their numbers are not the last person's. */
function pickHat(key) {
  state.hat = key;
  state.tab = TABS[role()][0][0];
  home();
  state.showAll = false;
  forgetCount();
  show();
}

// ----------------------------------------------------------------- alerts ---
// The number on the 🔔 tab, the notification bar on each home screen, and the rows they share.
const badge = (n) => (n > 9 ? '9+' : String(n));
let countSeq = 0;

/** Who the numbers are for, in the words the server checks: "student:7", "teacher" or "coordinator:3". */
const audienceKey = () => (role() === 'teacher' ? 'teacher' : state.hat);

function setAlertCount(n) {
  if (n === state.alertCount) return;
  state.alertCount = n;
  const tab = document.querySelector('#tabs [data-tab="alerts"]');
  if (!tab) return;
  tab.querySelector('.num')?.remove();
  if (n) tab.append(h('span', { class: 'num', 'aria-label': `${n} alerts` }, badge(n)));
}

/** Someone else is on screen: their number is not the last person's. */
function forgetCount() {
  state.alertCount = 0;
  countSeq++; // a number still on its way belongs to the last person
  countAt = 0;
}

/** Asked for in the background, so the number stays right on screens that do not carry it. At most every 5 seconds unless forced. */
let countAt = 0;
async function refreshAlertCount(force = false) {
  if (!force && Date.now() - countAt < 5000) return;
  countAt = Date.now();
  const seq = ++countSeq;
  const who = audienceKey();
  try {
    const { count } = await api(`/alerts?for=${encodeURIComponent(who)}&summary=1`);
    if (seq === countSeq && who === audienceKey()) setAlertCount(count);
  } catch { /* a number that cannot be fetched stays as it was */ }
}

/** "I have looked": all of it, or one subject. What still waits on them keeps counting. */
async function markRead(subject) {
  try {
    await api('/alerts/read', { method: 'POST', body: { for: audienceKey(), ...(subject === undefined ? {} : { subject }) } });
  } catch { /* looked at but not saved: it shows as new once more */ }
  refreshAlertCount(true);
}

const ALERT_ICON = {
  cover: '🔄', new_task: '📘', due_soon: '⏰', overdue: '⏰', redo: '🔁', feedback: '💬', reminder: '🔔', change: '✏️', cancelled: '🚫', message: '✉️',
  stuck: '🛑', question: '❓', not_received: '📭', cant_upload: '📵', review: '📥', vacancy: '⚠️', behind: '📉', moved: '🔀',
};

/** One notification. With `goTo` it is a button that takes them to the thing. */
function alertRow(i, goTo) {
  const body = [
    h('span', { class: 'a-ico', 'aria-hidden': 'true' }, ALERT_ICON[i.kind] ?? '🔔'),
    h('span', { class: 'a-body' },
      h('span', { class: 'a-title' }, i.title, i.new ? h('span', { class: 'a-new' }, 'NEW') : null),
      i.detail ? h('span', { class: 'a-detail' }, i.detail) : null),
    h('span', { class: 'a-side' }, i.at ? h('span', { class: 'a-time' }, ago(i.at)) : null, goTo ? h('span', { class: 'a-go', 'aria-hidden': 'true' }, '›') : null),
  ];
  return goTo ? h('button', { type: 'button', class: `alert c-${i.tone}`, onclick: () => goTo(i) }, body) : h('div', { class: `alert c-${i.tone}` }, body);
}

/** The few that matter most, at the top of a home screen. "See all" opens the Alerts tab. */
function alertBar(list, goTo) {
  const shown = (list?.items ?? []).filter((i) => i.new || i.action).slice(0, 3);
  if (!shown.length) return null;
  return h('section', { class: 'alertbar', 'aria-label': 'Notifications' },
    h('div', { class: 'alertbar-head' },
      h('span', { class: 'alertbar-title' }, `🔔 ${plural(list.count, 'notification')}`),
      h('button', { type: 'button', class: 'more', onclick: () => { state.tab = 'alerts'; home(); show(); } }, 'See all')),
    h('div', { class: 'stack' }, shown.map((i) => alertRow(i, goTo))));
}

/** The whole list. A student's: what still waits on them first, then the rest by day. Staff: what is new, then what still waits. */
function alertFeed(items, goTo, whenEmpty, { byNew = false } = {}) {
  if (!items.length) return h('div', { class: 'card' }, emptyState('🔔', whenEmpty));
  if (byNew) {
    const fresh = items.filter((i) => i.new);
    const rest = items.filter((i) => !i.new);
    return [
      fresh.length ? [sectionTitle('New', fresh.length), h('div', { class: 'stack' }, fresh.map((i) => alertRow(i, goTo)))] : null,
      rest.length ? [sectionTitle(fresh.length ? 'Still waiting' : 'Waiting for you', rest.length), h('div', { class: 'stack' }, rest.map((i) => alertRow(i, goTo)))] : null,
    ];
  }
  const needs = items.filter((i) => i.action);
  const days = new Map();
  for (const i of items.filter((x) => !x.action)) {
    const day = i.at ? dayLabel(i.at) : 'Earlier';
    days.set(day, [...(days.get(day) ?? []), i]);
  }
  return [
    needs.length ? [sectionTitle('Needs you', needs.length), h('div', { class: 'stack' }, needs.map((i) => alertRow(i, goTo)))] : null,
    [...days].map(([day, list]) => [sectionTitle(day, list.length), h('div', { class: 'stack' }, list.map((i) => alertRow(i, goTo)))]),
  ];
}

/** A row of choices over a list: all of it, or one subject or class. `pick` gets the value, or null for All. */
function filterChips(values, current, pick) {
  return h('div', { class: 'seg filters' }, [[null, 'All'], ...values.map((v) => [v, v])].map(([value, label]) =>
    h('button', { type: 'button', class: value === current ? 'on' : '', onclick: () => pick(value) }, label)));
}

const goStudent = (i) => open({ type: 'subject', subject: i.subject, label: i.subject || 'Other work' });
const goTeacher = (i) => (i.kind === 'moved' ? open({ type: 'history', id: i.studentId }) : open({ type: 'assignment', id: i.assignmentId, focus: i.workId }));
const goCoordinator = (i) => {
  home();
  if (i.link === 'people') { peopleUi.sub = 'teachers'; state.tab = 'people'; } else state.tab = 'classes';
  return show();
};

/** A link that works once, for ten minutes, to open this same dashboard in the phone's browser. */
async function openInBrowser() {
  const { url } = await api('/browser-link', { method: 'POST', body: {} });
  if (tg?.openLink) tg.openLink(url, { try_browser: 'chrome' });
  else window.open(url, '_blank', 'noopener');
  toast('Opening your browser…');
}
async function signOut() {
  await api('/session/end', { method: 'POST', body: {} });
  state.me = null;
  $('header').replaceChildren();
  $('tabs').replaceChildren();
  $('view').replaceChildren(signInCard('You are signed out.'));
}

function signInCard(message) {
  return h('div', { class: 'card signin' },
    h('div', { class: 'big', 'aria-hidden': 'true' }, '🔒'),
    h('h2', null, inTelegram ? 'Please open the app again' : 'Open this from Telegram'),
    h('p', { class: 'muted' }, message),
    inTelegram ? null : h('ol', null,
      h('li', null, 'Open the Classroom Companion bot in Telegram.'),
      h('li', null, 'Send /dashboard and tap “Open dashboard”.'),
      h('li', null, 'Or open the app there and tap the 🖥️ button at the top.')));
}

let renderSeq = 0;
let renderedKey = '';
async function show() {
  chrome();
  const seq = ++renderSeq;
  document.querySelector('.fab')?.remove();
  if (state.detail) tg?.BackButton?.show?.(); else tg?.BackButton?.hide?.();
  // A new screen shows placeholders. The same screen after a tap keeps what it had until the new one is ready.
  const d = state.detail;
  const key = `${state.hat}|${state.tab}|${d ? JSON.stringify([d.type, d.id ?? d.studentId ?? d.classId ?? d.bucket ?? d.tile?.name ?? d.subject ?? '', d.as ?? '', d.classId ?? '']) : ''}`;
  if (key !== renderedKey) { renderedKey = key; window.scrollTo(0, 0); $('view').replaceChildren(...skeletons()); }
  // What a screen hands back besides its nodes: the alert number it already knows, and what to do once it is on screen.
  const ctx = {};
  try {
    const nodes = state.detail ? await DETAIL[state.detail.type](state.detail, ctx) : await VIEWS[`${role()}.${state.tab}`](ctx);
    if (seq === renderSeq) {
      $('view').replaceChildren(...[nodes].flat(Infinity).filter(Boolean));
      if (ctx.count != null) setAlertCount(ctx.count); else refreshAlertCount();
      ctx.after?.();
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    $('view').replaceChildren(err.status === 401 ? signInCard(err.message)
      : h('div', null, emptyState('⚠️', err.message), h('div', { class: 'center' }, button('Retry', show))));
  }
}
/** Go one screen deeper. "Back" returns to where they came from, however many screens deep that is. */
const open = (detail) => { if (state.detail) state.trail.push(state.detail); state.detail = detail; return show(); };
/** Swap this screen for another, so "back" does not return to it (a form that has just been saved). */
const replace = (detail) => { state.detail = detail; return show(); };
const back = () => { state.detail = state.trail.pop() ?? null; return show(); };
tg?.BackButton?.onClick?.(back);
// Telegram's own back button inside Telegram. Its script also defines a BackButton in a plain browser tab, where it does
// nothing, so the test is whether we are really inside Telegram: the browser dashboard needs the link.
const backLink = () => (inTelegram && tg?.BackButton ? null : h('div', { style: 'margin:4px 0 12px' }, button('← Back', back, 'ghost sm')));

function fab() {
  document.body.append(button('＋ New task', () => open({ type: 'form' }), 'fab'));
}

const VIEWS = {};
const DETAIL = {};
const sectionTitle = (text, count, more) => h('div', { class: 'section-title' }, text, count != null ? h('span', { class: 'count' }, count) : null, more ?? null);
const bar = (parts, total) => h('div', { class: 'bar', role: 'img', 'aria-label': parts.filter(([n]) => n).map(([n, , l]) => `${n} ${l}`).join(', ') },
  parts.map(([n, c]) => (n ? h('i', { style: `--c:var(--${c});width:${(100 * n) / total}%` }) : null)));
const legend = (parts) => h('div', { class: 'legend' }, parts.filter(([n]) => n).map(([n, c, l]) => h('span', { style: `--c:var(--${c})` }, `${n} ${l}`)));
/** A number with a label. With `onclick` it is a button that opens the list behind the number. */
const tile = (n, label, emoji, colour, hot, onclick) => {
  const inside = [h('span', { class: 'ico', 'aria-hidden': 'true' }, emoji), h('div', null, h('b', null, n), h('span', null, label)),
    onclick ? h('span', { class: 'go', 'aria-hidden': 'true' }, '›') : null];
  return onclick
    ? h('button', { type: 'button', class: `tile tap ${hot ? 'hot' : ''}`, style: `--c:var(--${colour})`, 'aria-label': `${n} ${label}: show who`, onclick }, inside)
    : h('div', { class: `tile ${hot ? 'hot' : ''}`, style: `--c:var(--${colour})` }, inside);
};

// ---------------------------------------------------------------- teacher ---
function demoCard() {
  if (!state.me.demo) return null;
  const select = h('select', { class: 'field' }, [[0, 'Now'], [5, '+5 hours'], [20, '+20 hours'], [30, '+30 hours'], [72, '+3 days']].map(([v, l]) => h('option', { value: v }, l)));
  const out = h('div', { class: 'pre muted' });
  return h('div', { class: 'card' },
    h('div', { class: 'muted' }, 'Demo: run the reminder job as if the time were'),
    h('div', { class: 'actions' }, select, button('Run', async () => {
      const r = await api('/demo/remind', { method: 'POST', body: { hours: Number(select.value) } });
      out.textContent = `As of ${r.asOf}\n${r.summary}`;
    }, 'ghost')),
    out);
}

const parts = (a) => [[a.completed, 'green', 'done'], [a.submitted, 'amber', 'to review'], [a.active, 'blue', 'working'], [a.replied, 'blue', 'replied'], [a.blocked, 'red', 'stuck'], [a.silent, 'grey', 'no reply'], [a.notJoined, 'grey', 'not joined']];

function taskCard(a) {
  const look = subjectLook(a.subject);
  const p = parts(a);
  return h('div', { class: 'card work tap', style: `--h:${look.hue}`, onclick: () => open({ type: 'assignment', id: a.id }) },
    h('div', { class: 'pad' },
      h('div', { class: 'row top-aligned' },
        h('div', { class: 'row grow', style: 'justify-content:flex-start' }, h('span', { class: 'badge', 'aria-hidden': 'true' }, look.emoji),
          h('div', { class: 'grow' }, h('h3', null, a.title), h('div', { class: 'muted' }, `${a.subject ?? 'Task'} · due ${a.due}${a.past ? ' (past)' : ''}`))),
        a.status === 'draft' ? chip('Draft', 'amber') : chip(a.class_name)),
      a.total ? [h('div', { style: 'margin-top:12px' }, bar(p, a.total)), legend(p)] : null));
}

/** Open one student's record: the teacher's own, or the coordinator's read-only one. `subject` narrows the coordinator's to one subject. */
const openStudent = ({ studentId, name, subject = null }) => open({ type: 'student', studentId, name, subject });

/** Names that open their student, for the short lists ("no reply yet", "not joined yet"). */
const pickList = (list) => h('div', { class: 'quick' }, list.map((s) =>
  h('button', { type: 'button', class: 'chip c-blue pick', onclick: () => openStudent({ studentId: s.studentId, name: s.name }) }, s.name)));

/**
 * One student who needs the teacher, and why. `as` is set when the coordinator is looking at a teacher's screen: she reads
 * all of it but cannot act on it, so the buttons that nudge, mark or open a task are left out.
 */
function personCard(p, { as = null, subject = null } = {}) {
  const readOnly = Boolean(as) || role() === 'coordinator';
  return h('div', { class: 'card person' }, avatar(p.name),
    h('div', { class: 'grow' },
      h('div', { class: 'row' }, h('span', { class: 'who' }, p.name), chip(p.className)),
      p.items.map((i) => h('div', { class: 'reason' },
        h('div', null, chip(i.label, REASON_COLOUR[i.code])),
        h('div', { class: 'muted', style: 'margin-top:4px' }, i.code === 'moved_in' ? i.title : `${i.title} · due ${i.due}`),
        readOnly ? null : h('div', { class: 'actions' },
          i.code === 'moved_in'
            ? button('What they did before', () => open({ type: 'history', id: p.studentId }), 'ghost sm')
            : button('Open', () => open({ type: 'assignment', id: i.assignmentId, focus: i.workId }), 'ghost sm'),
          ['not_seen', 'seen_silent', 'overdue', 'overdue_silent', 'overdue_unseen', 'overdue_stuck', 'stuck', 'stuck_answered', 'redo'].includes(i.code)
            ? button('Nudge', async () => toast((await api(`/teacher/work/${i.workId}/nudge`, { method: 'POST' })).message), 'ghost sm') : null,
          i.code === 'cant_upload' ? button('Received in class', async () => { await api(`/teacher/work/${i.workId}/received`, { method: 'POST' }); toast('Marked'); return show(); }, 'sm') : null))),
      h('div', { class: 'actions' }, button('Student record', () => openStudent({ studentId: p.studentId, name: p.name, subject }), 'ghost sm'))));
}

VIEWS['teacher.today'] = async (ctx) => {
  // A teacher of two sections sees one at a time.
  const classes = myClasses();
  if (classes.length > 1 && !classes.some((c) => c.classId === state.todayClass)) state.todayClass = classes[0].classId;
  const picked = classes.length > 1 ? classes.find((c) => c.classId === state.todayClass) : null;
  const [t, tasks, alerts] = await Promise.all([
    api(picked ? `/teacher/today?class=${picked.classId}` : '/teacher/today'),
    api('/teacher/assignments').catch(() => ({ assignments: [] })),
    api('/alerts?for=teacher').catch(() => null), // the bar is a nicety: Today still opens without it
  ]);
  if (alerts) ctx.count = alerts.count;
  fab();
  const active = tasks.assignments.filter((a) => a.status === 'published' && !a.past && (!picked || a.class_name === picked.className)).reverse().slice(0, 4);
  const first = thisTeacher()?.name.split(' ')[0];
  const listOf = (bucket) => () => open({ type: 'bucket', bucket, classId: picked?.classId ?? null });
  const urgent = t.needsYou.length;
  const { handedIn, stuck, asked } = t.recent;

  const shownPeople = state.showAll ? t.needsYou : t.needsYou.slice(0, 6);
  const talk = [
    sectionTitle('🗣️ Talk to first', urgent || null, urgent > 6 ? h('button', { class: 'more', onclick: () => { state.showAll = !state.showAll; show(); } }, state.showAll ? 'Show fewer' : `Show all ${urgent}`) : null),
    urgent ? h('div', { class: 'stack' }, shownPeople.map((p) => personCard(p)))
      : h('div', { class: 'card' }, emptyState(!t.total ? '🌱' : '🎉', !t.total ? 'No active tasks yet. Tap “New task” to start.' : t.notJoined.length ? 'Nobody who has joined needs chasing right now.' : 'Nobody needs chasing right now.')),
  ];
  const side = [
    t.toReview.length ? [sectionTitle('📝 Waiting for your review', t.toReview.length), h('div', { class: 'stack' }, t.toReview.map((r) =>
      h('div', { class: 'card person tap', onclick: () => open({ type: 'assignment', id: r.assignmentId, focus: r.workId }) }, avatar(r.name),
        h('div', { class: 'grow' }, h('div', { class: 'row' }, h('span', { class: 'who' }, r.name), chip('Review', 'amber')), h('div', { class: 'muted' }, `${r.className} · ${r.title}`)))))] : null,
    active.length ? [sectionTitle('📬 Open tasks', null, h('button', { class: 'more', onclick: () => { state.tab = 'tasks'; show(); } }, 'See all')), h('div', { class: 'stack' }, active.map(taskCard))] : null,
    t.noReply.length || t.notJoined.length ? [sectionTitle('Quiet for now'),
      h('div', { class: 'card muted' },
        t.students.noReply.length ? [h('p', null, 'No reply yet, nothing due soon:'), pickList(t.students.noReply)] : null,
        t.students.notJoined.length ? h('details', null, h('summary', null, plural(t.notJoined.length, 'student') + ' not joined yet'), pickList(t.students.notJoined)) : null)] : null,
    demoCard(),
  ];

  return [
    h('section', { class: 'hero' },
      h('h2', null, `${greeting()}${first ? `, ${first}` : ''} 👋`),
      h('p', null, !t.total ? 'No tasks are running yet.' : urgent ? `${plural(urgent, 'student')} could use a word from you.` : t.toReview.length ? `${plural(t.toReview.length, 'piece')} of work waiting for your review.` : 'Everything is on track. 🎉'),
      h('div', { class: 'chips' },
        chip(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })),
        t.total ? [handedIn ? chip(`${handedIn} handed in (24 h)`) : null, stuck ? chip(`${stuck} got stuck`) : null, asked ? chip(`${asked} asked a question`) : null] : null),
      picked ? h('div', { class: 'seg' }, classes.map((c) => h('button', { class: c.classId === state.todayClass ? 'on' : '', onclick: () => { state.todayClass = c.classId; show(); } }, c.className))) : null),
    alertBar(alerts, goTeacher),
    h('div', { class: 'tiles' },
      tile(urgent, 'to talk to', '🗣️', 'red', urgent > 0, listOf('talk')), tile(t.toReview.length, 'to review', '📝', 'amber', t.toReview.length > 0, listOf('review')),
      tile(t.onTrack, 'on track', '✅', 'green', false, listOf('track')), tile(t.notJoined.length, 'not joined yet', '📵', 'grey', false, listOf('notjoined'))),
    h('div', { class: 'cols', style: 'margin-top:8px' }, h('div', null, talk), h('div', null, side)),
  ];
};

VIEWS['teacher.alerts'] = async (ctx) => {
  const list = await api('/alerts?for=teacher');
  ctx.count = list.count;
  ctx.after = () => markRead();
  const n = (...kinds) => list.items.filter((i) => kinds.includes(i.kind)).length;
  const classes = [...new Set(list.items.map((i) => i.className).filter(Boolean))].sort();
  let only = null;
  const filters = h('div');
  const feed = h('div');
  const draw = () => {
    filters.replaceChildren(classes.length > 1 ? filterChips(classes, only, (v) => { only = v; draw(); }) : '');
    feed.replaceChildren(...[alertFeed(list.items.filter((i) => only == null || i.className === only), goTeacher,
      only ? `Nothing needs you in ${only}.` : 'Nothing needs you right now. Stuck students, questions and work to check will show up here.', { byNew: true })].flat(Infinity).filter(Boolean));
  };
  draw();
  return [
    h('section', { class: 'hero' },
      h('h2', null, '🔔 Alerts'),
      h('p', null, list.items.length ? `${plural(list.items.length, 'thing')} to look at.` : 'Nothing needs you right now. 🎉'),
      h('div', { class: 'chips' },
        n('stuck') ? chip(`${n('stuck')} stuck`) : null, n('question') ? chip(plural(n('question'), 'question')) : null,
        n('review') ? chip(`${n('review')} to review`) : null, n('cant_upload', 'not_received') ? chip(plural(n('cant_upload', 'not_received'), 'file problem')) : null)),
    filters,
    feed,
  ];
};

VIEWS['teacher.tasks'] = async () => {
  const { assignments } = await api('/teacher/assignments');
  fab();
  if (!assignments.length) return emptyState('📋', 'No tasks yet. Tap “New task”, or just type one to the bot.');
  const drafts = assignments.filter((a) => a.status === 'draft');
  const running = assignments.filter((a) => a.status !== 'draft' && !a.past);
  const past = assignments.filter((a) => a.status !== 'draft' && a.past);
  const group = (title, list) => (list.length ? [sectionTitle(title, list.length), h('div', { class: 'cards' }, list.map(taskCard))] : null);
  return [group('✏️ Drafts, not sent', drafts), group('📬 Open', running), group('🗂️ Past their due date', past)];
};

function submissionView(s) {
  const holder = h('div', { class: 'bubble' }, h('div', { class: 'muted' }, `${s.kind === 'in_class' ? 'Received in class' : s.kind} · ${s.at}`));
  if (s.text && s.kind !== 'in_class') holder.append(h('div', { class: 'pre' }, s.text));
  if (s.hasFile) {
    const actions = h('div', { class: 'actions' });
    holder.append(actions);
    actions.append(button(s.kind === 'photo' ? 'Preview photo' : 'Load file', async () => {
      const res = await fetch(`/api/submissions/${s.id}/file`, { headers: authHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Could not load the file');
      const file = await res.blob(); // the server labels only plain images and audio as such
      const url = URL.createObjectURL(file);
      if (file.type.startsWith('image/')) holder.append(h('img', { class: 'preview', src: url, alt: 'Submitted photo' }));
      else if (file.type.startsWith('audio/')) holder.append(h('audio', { controls: true, src: url, style: 'width:100%' }));
      else holder.append(h('a', { href: url, download: s.fileName ?? 'submission' }, 'Download file'));
      actions.remove();
    }, 'ghost sm'));
  }
  return holder;
}

const feedbackView = (f) => h('div', { class: `bubble ${f.decision === 'completed' ? 'good' : 'redo'}` },
  h('div', { class: 'row' }, chip(f.decision === 'completed' ? 'Complete' : 'Redo', f.decision === 'completed' ? 'green' : 'amber'), h('span', { class: 'muted' }, f.at)),
  f.text ? h('div', { class: 'pre', style: 'margin-top:4px' }, f.text) : null,
  fileList(f.files));

DETAIL.assignment = async ({ id, focus }) => {
  const { assignment: a, work } = await api(`/teacher/assignments/${id}`);
  const refresh = () => show();
  const look = subjectLook(a.subject);
  const count = (status) => work.filter((w) => w.status === status).length;
  const p = [[count('completed'), 'green', 'done'], [count('submitted'), 'amber', 'to review'], [work.filter((w) => ['acknowledged', 'in_progress', 'needs_revision'].includes(w.status)).length, 'blue', 'working'],
    [count('blocked'), 'red', 'stuck'], [work.filter((w) => w.status === 'assigned' && w.linked).length, 'grey', 'no reply'], [work.filter((w) => !w.linked).length, 'grey', 'not joined']];

  const row = (w) => {
    const requestId = uid();
    const feedbackBox = h('textarea', { placeholder: 'Feedback the student will receive (or just attach a file)' });
    const feedbackFiles = attachPicker({ label: '📎 Attach a file' });
    const messageBox = h('textarea', { placeholder: 'Message to this student (or just attach a file)' });
    const messageFiles = attachPicker({ label: '📎 Attach a file' });
    const messageArea = h('div', { hidden: true }, messageBox, messageFiles.node);
    const send = (decision) => async () => {
      if (feedbackFiles.busy()) return toast(STILL_SENDING);
      if (!feedbackBox.value.trim() && !feedbackFiles.ids().length) return toast('Write some feedback, or attach a file.');
      await api(`/teacher/work/${w.workId}/feedback`, { method: 'POST', body: { text: feedbackBox.value.trim(), decision, attachmentIds: feedbackFiles.ids(), requestId: `${requestId}-${decision}` } });
      toast('Feedback sent');
      return refresh();
    };
    const isOpen = ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'].includes(w.status);
    const evidence = !w.linked ? 'Not joined yet' : w.status !== 'assigned' ? null : w.seen ? 'Saw it, no reply' : w.delivered ? 'Delivered, no sign they saw it' : 'Not delivered yet';
    return h('div', { class: 'card', id: `w${w.workId}` },
      h('div', { class: 'row top-aligned' },
        h('div', { class: 'row', style: 'justify-content:flex-start' }, avatar(w.name, 'sm'), h('h3', null, w.name)),
        h('span', null, w.overdue ? chip('Overdue', 'red') : w.late ? chip('Late', 'amber') : null, ' ', chip(w.statusLabel, STATUS_COLOUR[w.status]))),
      evidence ? h('div', { class: 'muted', style: 'margin-top:6px' }, evidence) : null,
      w.note && !['completed', 'cancelled', 'excused'].includes(w.status)
        ? h('div', { class: 'muted', style: 'margin-top:6px' }, w.status === 'submitted' ? `Said earlier: “${w.note}”` : `“${w.note}”`) : null,
      w.submissions.map(submissionView),
      w.feedback.map(feedbackView),
      w.status === 'submitted' ? [h('div', { style: 'margin-top:10px' }, feedbackBox, feedbackFiles.node), h('div', { class: 'actions' }, button('✅ Complete', send('completed'), 'good'), button('🔁 Needs redo', send('needs_revision'), 'ghost'))] : null,
      a.status === 'published' && w.status !== 'submitted' ? [
        messageArea,
        h('div', { class: 'actions' },
          isOpen && w.linked ? button('Nudge', async () => toast((await api(`/teacher/work/${w.workId}/nudge`, { method: 'POST' })).message), 'ghost sm') : null,
          w.linked ? button('Message', async () => {
            if (messageArea.hidden) { messageArea.hidden = false; messageBox.focus(); return; }
            if (messageFiles.busy()) return toast(STILL_SENDING);
            if (!messageBox.value.trim() && !messageFiles.ids().length) return toast('Write a message, or attach a file.');
            await api(`/teacher/work/${w.workId}/message`, { method: 'POST', body: { text: messageBox.value.trim(), attachmentIds: messageFiles.ids(), requestId: uid() } });
            toast('Sent');
            return refresh();
          }, 'ghost sm') : null,
          isOpen ? button('Received in class', async () => { await api(`/teacher/work/${w.workId}/received`, { method: 'POST' }); return refresh(); }, 'ghost sm') : null),
      ] : null);
  };

  let confirmCancel = false;
  const moreFiles = attachPicker({ label: '📎 Choose files', hint: a.status === 'published' ? 'students get them right away' : 'they go out with the task' });
  const moreArea = h('div', { class: 'panel', hidden: true }, moreFiles.node,
    h('div', { class: 'actions' }, button('Add to this task', async () => {
      if (moreFiles.busy()) return toast(STILL_SENDING);
      if (!moreFiles.ids().length) return toast('Choose a file first.');
      await api(`/teacher/assignments/${a.id}/files`, { method: 'POST', body: { attachmentIds: moreFiles.ids() } });
      toast(a.status === 'published' ? 'Added. Students are getting it.' : 'Added');
      return refresh();
    })));
  const nodes = [
    backLink(),
    h('div', { class: 'card work', style: `--h:${look.hue}` }, h('div', { class: 'pad' },
      h('div', { class: 'row top-aligned' },
        h('div', { class: 'row grow', style: 'justify-content:flex-start' }, h('span', { class: 'badge', 'aria-hidden': 'true' }, look.emoji),
          h('div', { class: 'grow' }, h('h3', null, a.title), h('div', { class: 'muted' }, [a.className, a.subject ?? '', a.topic || null, `due ${a.due}`].filter((x) => x !== null).join(' · ')))),
        chip(a.status === 'draft' ? 'Draft, not sent' : a.status === 'cancelled' ? 'Cancelled' : a.className, a.status === 'draft' ? 'amber' : 'grey')),
      h('div', { class: 'pre', style: 'margin-top:12px' }, a.instructions),
      fileList(a.files),
      work.length ? [h('div', { style: 'margin-top:14px' }, bar(p, work.length)), legend(p)] : null,
      a.status !== 'cancelled' ? h('div', { class: 'actions' },
        a.status === 'draft' ? button('✅ Send to students', async () => { await api(`/teacher/assignments/${a.id}/publish`, { method: 'POST' }); toast('Sent'); return refresh(); }) : null,
        button('✏️ Edit', () => open({ type: 'form', edit: a }), 'ghost'),
        button('📎 Add file', () => { moreArea.hidden = !moreArea.hidden; }, 'ghost'),
        button('Cancel task', async () => {
          if (!confirmCancel) { confirmCancel = true; return toast('Tap “Cancel task” again to confirm. Students will be told.'); }
          await api(`/teacher/assignments/${a.id}/cancel`, { method: 'POST' });
          return refresh();
        }, 'danger')) : null,
      a.status !== 'cancelled' ? moreArea : null)),
    sectionTitle('Students', work.length),
    h('div', { class: 'cards' }, work.map(row)),
  ];
  if (focus) setTimeout(() => $(`w${focus}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  return nodes;
};

/** A student who moved in: what they did before in this teacher's subject, what was put on their list, and what was left out. */
DETAIL.history = async ({ id }) => {
  const x = await api(`/teacher/students/${id}/history`);
  const line = (title, sub, tag) => h('div', { class: 'card', style: 'padding:10px 14px' },
    h('div', { class: 'row top-aligned' }, h('div', { class: 'grow' }, h('strong', null, title), sub ? h('div', { class: 'muted' }, sub) : null), tag ? chip(tag, 'grey') : null));
  const none = (text) => h('div', { class: 'card' }, emptyState('📭', text));
  return [
    backLink(),
    h('section', { class: 'hero' },
      h('h2', null, x.name),
      h('p', null, x.back ? `Back in ${x.className}${x.movedAt ? ` · ${x.movedAt}` : ''}.` : x.from ? `Moved into ${x.className} from ${x.from}${x.movedAt ? ` · ${x.movedAt}` : ''}.` : `In ${x.className}.`),
      h('div', { class: 'chips' }, x.given.length ? chip(`${x.given.length} to catch up`, 'blue') : null, x.skipped.length ? chip(`${x.skipped.length} left out`, 'grey') : null)),
    sectionTitle('Done before, in your subject', x.earlier.length || null),
    x.earlier.length ? h('div', { class: 'stack' }, x.earlier.map((e) => line(e.title, [e.subject, e.className, `due ${e.due}`].filter(Boolean).join(' · '), e.status))) : none('Nothing from their other sections in your subject.'),
    x.given.length ? [sectionTitle('Put on their list to catch up', x.given.length), h('div', { class: 'stack' }, x.given.map((g) => line(g.title, [g.subject, `due ${g.due}`].filter(Boolean).join(' · '))))] : null,
    x.skipped.length ? [sectionTitle('Left out: looks like work they already did', x.skipped.length),
      h('div', { class: 'stack' }, x.skipped.map((k) => line(k.title, `Like “${k.because}”, which they did before. Set it again as a new task if they should redo it.`))),
    ] : null,
  ];
};

DETAIL.form = async ({ edit }) => {
  const { classes } = await api('/teacher/classes');
  const requestId = uid();
  // Both: a teacher who takes one subject in two sections may give each a task in one go.
  const both = edit ? null : thisTeacher()?.both ?? null;
  const bothClasses = both ? both.classIds.map((id) => classes.find((c) => c.classId === id)).filter(Boolean) : [];
  let choice = edit ? edit.classId : classes[0]?.classId; // a class id, or 'both'

  const pad = (n) => String(n).padStart(2, '0');
  const dueAt = (days) => { const d = new Date(Date.now() + days * 86400000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T20:00`; };
  const title = h('input', { maxLength: 120, value: edit?.title ?? '', placeholder: 'Exercise 4.2, Q1–Q8' });
  const topic = h('input', { maxLength: 60, value: edit?.topic ?? '', placeholder: 'e.g. Linear equations' });
  const instructions = h('textarea', { maxLength: 1500, value: edit?.instructions ?? '', placeholder: 'What should students do?' });
  const files = attachPicker({ label: '📎 Attach files', hint: 'optional' });
  const due = h('input', { type: 'datetime-local', value: edit?.dueLocal ?? dueAt(1) });
  const studentsBox = h('div', { class: 'checks' });
  const studentsArea = h('div');
  const clashBox = h('div', { class: 'warn', hidden: true });
  const picker = h('div', { class: 'seg' });

  const targets = () => (choice === 'both' ? bothClasses : classes.filter((c) => c.classId === choice));
  const fillStudents = () => {
    if (choice === 'both') {
      studentsArea.replaceChildren(h('div', { class: 'card muted' }, `Whole classes: ${bothClasses.map((c) => `${c.className} (${c.students.length})`).join(' + ')}. Each section gets a task of its own, tracked apart.`));
      return;
    }
    const cls = classes.find((c) => c.classId === choice);
    studentsBox.replaceChildren(...(cls?.students ?? []).map((s) =>
      h('label', null, h('input', { type: 'checkbox', checked: true, value: s.studentId }), `${s.name}${s.linked ? '' : ' (not joined yet)'}`)));
    const setAll = (on) => studentsBox.querySelectorAll('input').forEach((i) => { i.checked = on; });
    studentsArea.replaceChildren(
      h('div', { class: 'quick' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => setAll(true) }, 'Everyone'), h('button', { type: 'button', class: 'btn ghost sm', onclick: () => setAll(false) }, 'No one')),
      h('div', { style: 'margin-top:8px' }, studentsBox));
  };
  const checkClash = async () => {
    const found = [];
    for (const c of targets()) {
      const r = await api(`/teacher/workload?classId=${c.classId}&due=${encodeURIComponent(due.value)}&exclude=${edit?.id ?? 0}`).catch(() => ({ clashes: [] }));
      if (r.clashes.length) found.push(`${c.className} already has ${r.clashes.length} due that day: ${r.clashes.map((x) => `${x.title}${x.teacher ? ` (${x.teacher})` : ''}`).join(', ')}`);
    }
    clashBox.hidden = !found.length;
    clashBox.textContent = found.length ? `⚠️ ${found.join('. ')}` : '';
  };
  const paintPicker = () => picker.replaceChildren(
    ...classes.map((c) => h('button', { type: 'button', class: c.classId === choice ? 'on' : '', onclick: () => { choice = c.classId; paintPicker(); fillStudents(); checkClash(); } }, c.className)),
    ...(bothClasses.length > 1 ? [h('button', { type: 'button', class: choice === 'both' ? 'on' : '', onclick: () => { choice = 'both'; paintPicker(); fillStudents(); checkClash(); } }, `Both (${bothClasses.map((c) => c.className).join(' + ')})`)] : []));
  due.addEventListener('change', checkClash);
  paintPicker();
  fillStudents();
  checkClash();

  const quickDue = h('div', { class: 'quick' }, [['Tomorrow', 1], ['In 3 days', 3], ['Next week', 7]].map(([label, days]) =>
    h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { due.value = dueAt(days); checkClash(); } }, label)));

  const submit = button(edit ? 'Save changes' : 'Send to students', async () => {
    if (!title.value.trim() || !instructions.value.trim()) return toast('Add a title and instructions.');
    if (files.busy()) return toast(STILL_SENDING);
    if (edit) {
      const r = await api(`/teacher/assignments/${edit.id}`, { method: 'PATCH', body: { title: title.value, instructions: instructions.value, dueLocal: due.value, topic: topic.value } });
      if (files.ids().length) await api(`/teacher/assignments/${edit.id}/files`, { method: 'POST', body: { attachmentIds: files.ids() } });
      toast(r.told || files.ids().length ? (edit.status === 'draft' ? 'Saved' : 'Saved. Students who have it are being told.') : r.changed ? 'Saved' : 'Nothing changed.');
      state.detail = state.trail.pop() ?? { type: 'assignment', id: edit.id };
      return show();
    }
    const base = { title: title.value, instructions: instructions.value, dueLocal: due.value, attachmentIds: files.ids(), requestId, ...(topic.value.trim() ? { topic: topic.value.trim() } : {}) };
    if (choice === 'both') {
      const r = await api('/teacher/assignments', { method: 'POST', body: { ...base, classIds: bothClasses.map((c) => c.classId) } });
      toast(r.status === 'already' ? 'Already sent' : `Sent to ${r.recipients} students: ${r.sections.map((s) => `${s.className} ${s.recipients}`).join(', ')}`);
      state.tab = 'tasks';
      home();
      return show();
    }
    const checked = [...studentsBox.querySelectorAll('input:checked')].map((i) => Number(i.value));
    if (!checked.length) return toast('Pick at least one student.');
    const r = await api('/teacher/assignments', { method: 'POST', body: { ...base, classId: choice, studentIds: checked } });
    const absent = r.unlinked?.length ?? 0;
    toast(r.status === 'already' ? 'Already sent' : `Sent to ${plural(r.recipients, 'student')}${absent ? `. ${absent} not joined yet` : ''}`);
    return replace({ type: 'assignment', id: r.assignmentId });
  });

  return [
    backLink(),
    h('div', { class: 'card' },
      h('h3', null, edit ? 'Edit task' : 'New task'),
      edit ? null : [h('label', null, 'Class'), picker],
      h('label', null, 'Title'), title,
      h('label', null, 'Chapter or topic (optional)'), topic,
      h('div', { class: 'muted small', style: 'margin-top:4px' }, 'Helps tell tasks apart when a student moves in: a task on a different topic is never taken for work they already did.'),
      h('label', null, 'Instructions'), instructions,
      h('label', null, 'Files (optional)'),
      edit?.files?.length ? [h('div', { class: 'muted small' }, 'Already on this task:'), fileList(edit.files)] : null,
      files.node,
      h('div', { class: 'muted small', style: 'margin-top:6px' }, 'Only if the task needs one, like a worksheet or a picture. A question such as “a + b = c, a = 1, b = 2, what is c?” needs no file.'),
      h('label', null, 'Due (school time)'), due, quickDue,
      clashBox,
      edit ? null : [h('label', null, 'Students'), studentsArea],
      h('div', { class: 'actions' }, submit)),
  ];
};

function addStudentsForm(classId) {
  const box = h('textarea', { placeholder: 'One name per line' });
  return h('div', { style: 'margin-top:14px' }, h('label', null, 'Add students'), box,
    h('div', { class: 'actions' }, button('Add & create invites', async () => {
      const names = box.value.split('\n').map((x) => x.trim()).filter(Boolean);
      const r = await api(`/classes/${classId}/students`, { method: 'POST', body: { names } });
      toast(`Added ${r.added.length}`);
      return show();
    })));
}

function rosterCard(s, extra) {
  let confirmed = !s.linked; // unlinking a joined student needs a second tap
  return h('div', { class: 'rosterrow' },
    avatar(s.name, 'sm'),
    h('div', { class: 'grow' }, h('div', { style: 'font-weight:700' }, s.name), !s.linked && s.link ? h('div', { class: 'muted pre small' }, s.code) : null),
    s.linked ? chip('Joined', 'green') : chip('Not joined', 'grey'),
    h('div', { class: 'actions' },
      !s.linked && s.link ? button('Copy invite link', () => copy(s.link), 'ghost sm') : null,
      button(s.linked ? 'Reset link' : 'New code', async () => {
        if (!confirmed) { confirmed = true; return toast(`Tap again to unlink ${s.name}'s phone and issue a new code.`); }
        const r = await api(`/students/${s.studentId}/reinvite`, { method: 'POST' });
        toast(`New code: ${r.code}`);
        return show();
      }, 'ghost sm'),
      extra));
}

VIEWS['teacher.activity'] = async () => {
  const { events } = await api('/teacher/activity');
  if (!events.length) return emptyState('🕑', 'Nothing has happened yet.');
  return h('div', { class: 'card' }, events.map((e) => h('div', { class: 'event' }, h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('div', { class: 'grow' },
      h('div', { class: 'row' }, h('div', { style: 'font-weight:700' }, [EVENT_LABEL[e.type] ?? e.type.replaceAll('_', ' '), e.student].filter(Boolean).join(' · ')), h('span', { class: 'muted when' }, e.at)),
      h('div', { class: 'muted' }, [e.className, eventDetail(e)].filter(Boolean).join(' · '))))));
};

// ---------------------------------------------------------------- students ---
// A tile for each student. Behind it is everything the app knows about them: who they are, every task with what they
// handed in and what the teacher said, and each thing they did. A teacher reads the tasks they teach; the coordinator,
// the whole school, read-only (and each opening is logged by the server).

const studentsUi = { section: null, filter: 'all', q: '' };

/** Where a student stands, in the words of the home screen: [label, colour]. */
const STANDING = {
  talk: ['Talk to', 'red'], review: ['To review', 'amber'], quiet: ['No reply yet', 'blue'], ontrack: ['On track', 'green'],
  notjoined: ['Not joined', 'grey'], new: ['No tasks yet', 'grey'],
};

/**
 * Which tiles each filter keeps. A tile is named by one word (`state`), but "to review" and "no reply" are everyone who is that,
 * whatever more urgent thing names them, because those are the lists the home screen opens. A filter's count is the length of its list.
 */
const IS = {
  talk: (t) => t.state === 'talk',
  review: (t) => t.toReview > 0,
  quiet: (t) => Boolean(t.quiet),
  ontrack: (t) => t.state === 'ontrack',
  notjoined: (t) => t.state === 'notjoined',
};
const FILTERS = [['all', 'All'], ['talk', 'Talk to'], ['review', 'To review'], ['quiet', 'No reply'], ['ontrack', 'On track'], ['notjoined', 'Not joined']];

/** What a section's students are, as buttons: each says how many, and opens exactly those students. */
const STATE_CHIPS = [['talk', 'to talk to', 'red'], ['review', 'to review', 'amber'], ['quiet', 'no reply', 'blue'], ['ontrack', 'on track', 'green'], ['notjoined', 'not joined', 'grey']];
const stateChips = (counts, onPick) => h('div', { class: 'quick states' }, STATE_CHIPS.filter(([key]) => counts[key]).map(([key, label, colour]) =>
  h('button', { type: 'button', class: `chip c-${colour} pick`, onclick: () => onPick(key) }, `${counts[key]} ${label}`)));

function studentTile(x, onOpen, { showSection = false } = {}) {
  const [label, colour] = STANDING[x.state] ?? STANDING.new;
  const notStarted = Math.max(0, x.total - x.done - x.toReview - x.working - x.stuck);
  const progress = x.total ? `${x.done} of ${x.total} done${x.toReview && x.state === 'review' ? ` · ${x.toReview} to review` : ''}` : x.state === 'new' ? null : 'No tasks yet';
  return h('button', { type: 'button', class: 'stile', style: `--c:var(--${colour})`, onclick: () => onOpen(x) },
    h('div', { class: 'srow' }, avatar(x.name), h('div', { class: 'grow' },
      h('div', { class: 'sname' }, x.name),
      h('div', { class: 'muted small' }, [showSection ? `Class ${x.className}` : null, progress].filter(Boolean).join(' · ') || ' '))),
    h('div', { class: 'quick' },
      chip(label, colour),
      x.toReview && x.state !== 'review' ? chip(`${x.toReview} to review`, 'amber') : null,
      x.quiet && x.state !== 'quiet' ? chip('No reply', 'blue') : null,
      x.catchUp ? chip(`${x.catchUp} to catch up`, 'blue') : null),
    x.why ? h('div', { class: 'muted small clamp' }, x.why) : null,
    x.total ? bar([[x.done, 'green', 'done'], [x.toReview, 'amber', 'to review'], [x.working, 'blue', 'working'], [x.stuck, 'red', 'stuck'], [notStarted, 'grey', 'not started']], x.total) : null,
    showSection && x.linked ? h('div', { class: 'muted small' }, x.lastActiveIso ? `Active ${ago(x.lastActiveIso)}` : 'Not active lately') : null);
}

/** Tiles with a search box and filter chips. They redraw in place; nothing is fetched again. */
function studentGrid(tiles, ui, onOpen, { empty = 'No students here yet.' } = {}) {
  const box = h('div', { class: 'sgrid' });
  const filters = h('div', { class: 'seg filters' });
  const search = h('input', { type: 'search', placeholder: 'Find a student', value: ui.q, autocomplete: 'off', 'aria-label': 'Find a student' });
  const count = (key) => (key === 'all' ? tiles.length : tiles.filter(IS[key]).length);
  const draw = () => {
    const rows = tiles.filter((t) => (ui.filter === 'all' || IS[ui.filter](t)) && (!ui.q || t.name.toLowerCase().includes(ui.q.toLowerCase())));
    box.replaceChildren(...(rows.length ? rows.map((t) => studentTile(t, onOpen)) : [h('div', { class: 'card', style: 'grid-column:1/-1' }, emptyState('🔍', tiles.length ? 'No one matches.' : empty))]));
    filters.replaceChildren(...FILTERS.filter(([key]) => key === 'all' || count(key) || ui.filter === key).map(([key, label]) =>
      h('button', { type: 'button', class: ui.filter === key ? 'on' : '', onclick: () => { ui.filter = key; draw(); } }, `${label} ${count(key)}`)));
  };
  search.addEventListener('input', () => { ui.q = search.value.trim(); draw(); });
  draw();
  return [h('div', { class: 'toolbar' }, search), filters, box];
}

// Adding students and sending invites are the coordinator's (People, Classes): a teacher's Students tab only reads.
VIEWS['teacher.students'] = async () => {
  const data = await api('/teacher/students');
  const sections = data.classes;
  if (!sections.length) return emptyState('👥', 'No sections yet.');
  if (!sections.some((c) => c.classId === studentsUi.section)) studentsUi.section = (sections.find((c) => c.classId === state.todayClass) ?? sections[0]).classId;
  const holder = h('div');
  const draw = () => {
    const c = sections.find((x) => x.classId === studentsUi.section);
    const joined = c.students.filter((x) => x.linked).length;
    const needs = c.students.filter((x) => x.state === 'talk').length;
    holder.replaceChildren(
      h('section', { class: 'hero' },
        h('h2', null, `👥 Class ${c.className}`),
        h('p', null, c.students.length ? `${plural(c.students.length, 'student')}${needs ? `, ${needs} could use a word from you` : ''}. Tap a student for everything about them.` : 'No students yet.'),
        h('div', { class: 'chips' }, chip(`${joined} of ${c.students.length} joined`), c.subjects.length ? chip(c.subjects.join(', ')) : null),
        sections.length > 1 ? h('div', { class: 'seg' }, sections.map((x) => h('button', { type: 'button', class: x.classId === studentsUi.section ? 'on' : '', onclick: () => { studentsUi.section = x.classId; studentsUi.filter = 'all'; draw(); } }, x.className))) : null),
      ...studentGrid(c.students, studentsUi, (x) => openStudent({ studentId: x.studentId, name: x.name }), { empty: 'No students yet. The school coordinator adds them.' }));
  };
  draw();
  return holder;
};

// ---- the lists behind the four numbers on the home screen ----
const BUCKET = {
  talk: ['🗣️', 'To talk to', 'Nobody needs chasing right now. 🎉'],
  review: ['📝', 'To review', 'Nothing is waiting for a review.'],
  track: ['✅', 'On track', 'Nobody yet. A student shows up here once they have work and nothing needs chasing.'],
  notjoined: ['📵', 'Not joined yet', 'Everyone has joined. 🎉'],
};

/** One student's work that has been handed in and waits for a check. A teacher taps a row to open the task; the coordinator, the record. */
function reviewCard(items, { as = null, subject = null } = {}) {
  const first = items[0];
  const readOnly = Boolean(as) || role() === 'coordinator';
  return h('div', { class: 'card person' }, avatar(first.name),
    h('div', { class: 'grow' },
      h('div', { class: 'row' }, h('span', { class: 'who' }, first.name), chip(first.className)),
      items.map((r) => h('button', {
        type: 'button', class: 'linkrow',
        onclick: () => (readOnly ? openStudent({ studentId: r.studentId, name: r.name, subject }) : open({ type: 'assignment', id: r.assignmentId, focus: r.workId })),
      }, h('span', { class: 't' }, r.title), h('span', { class: 'muted' }, r.submittedAt ? `handed in ${ago(r.submittedAt)}` : ''))),
      h('div', { class: 'actions' }, button('Student record', () => openStudent({ studentId: first.studentId, name: first.name, subject }), 'ghost sm'))));
}

DETAIL.bucket = async ({ bucket, classId, as, subject, teacherName }) => {
  const [emoji, title, none] = BUCKET[bucket];
  const q = new URLSearchParams({ ...(classId ? { class: classId } : {}), ...(as ? { as } : {}) });
  const onTile = (x) => openStudent({ studentId: x.studentId, name: x.name, subject });
  let summary;
  let list;
  if (bucket === 'talk' || bucket === 'review') {
    q.set('peek', '1'); // opening a list is not "opening the morning list"
    const t = await api(`/teacher/today?${q}`);
    if (bucket === 'talk') {
      summary = t.needsYou.length ? plural(t.needsYou.length, 'student') : '';
      list = t.needsYou.map((p) => personCard(p, { as, subject }));
    } else {
      const by = new Map();
      for (const r of t.toReview) by.set(r.studentId, [...(by.get(r.studentId) ?? []), r]);
      summary = t.toReview.length ? `${plural(t.toReview.length, 'piece')} of work from ${plural(by.size, 'student')}` : '';
      list = [...by.values()].map((items) => reviewCard(items, { as, subject }));
    }
    list = list.length ? h('div', { class: 'stack' }, list) : h('div', { class: 'card' }, emptyState(emoji, none));
  } else {
    const { classes } = await api(`/teacher/students?${q}`);
    const tiles = classes.flatMap((c) => c.students).filter((x) => x.state === (bucket === 'track' ? 'ontrack' : 'notjoined'));
    summary = tiles.length ? plural(tiles.length, 'student') : '';
    list = tiles.length ? h('div', { class: 'sgrid' }, tiles.map((x) => studentTile(x, onTile))) : h('div', { class: 'card' }, emptyState(emoji, none));
  }
  return [
    backLink(),
    h('section', { class: 'hero' }, h('h2', null, `${emoji} ${title}`), h('p', null, [summary, teacherName].filter(Boolean).join(' · ') || ' ')),
    h('div', { style: 'margin-top:14px' }, list),
  ];
};

// ---- one student ----
const ACTIVE = ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'];
const TASK_FILTERS = [['all', 'All'], ['open', 'To do'], ['submitted', 'Handed in'], ['completed', 'Done']];

/** What an event adds to its name: the words a student wrote, the decision, the kind of file. */
function eventNote(e) {
  if (e.type === 'feedback_sent') return e.detail === 'completed' ? 'marked complete' : e.detail === 'needs_revision' ? 'asked for a redo' : null;
  if (e.type === 'submission_received') return e.detail ? `as ${String(e.detail).replaceAll('_', ' ')}` : null;
  if (e.type.startsWith('flag_')) return e.detail ? `“${e.detail}”` : null;
  return e.detail && e.detail !== e.title ? e.detail : null;
}

const eventRow = (e) => h('div', { class: 'event' }, h('span', { class: 'dot', 'aria-hidden': 'true' }),
  h('div', { class: 'grow' },
    h('div', { class: 'row' }, h('div', { style: 'font-weight:700' }, EVENT_LABEL[e.type] ?? e.type.replaceAll('_', ' ')), h('span', { class: 'muted when' }, e.at)),
    h('div', { class: 'muted' }, [e.title, e.subject, e.className, eventNote(e), e.by === 'student' ? 'by the student' : e.by === 'staff' ? 'by staff' : null].filter(Boolean).join(' · '))));

/** One task of a student's, opened: what was set, what they handed in, what the teacher said. */
function recordTask(t, { canOpen }) {
  const look = subjectLook(t.subject);
  return h('details', { class: 'card work compact', style: `--h:${look.hue}` },
    h('summary', null,
      h('span', { class: 'badge', 'aria-hidden': 'true' }, look.emoji),
      h('div', { class: 'grow' },
        h('h3', null, t.title),
        h('div', { class: 'muted' }, [t.subject, t.topic, t.className, `due ${t.due}`].filter(Boolean).join(' · ')),
        t.overdue || t.late || t.catchUp ? h('div', { class: 'flags' }, t.overdue ? chip('Overdue', 'red') : null, t.late ? chip('Handed in late', 'amber') : null, t.catchUp ? chip('Catching up', 'blue') : null) : null),
      chip(t.statusLabel, STATUS_COLOUR[t.status]),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '⌄')),
    h('div', { class: 'body' },
      t.teacher ? h('div', { class: 'muted' }, `Set by ${t.teacher}`) : null,
      h('div', { class: 'pre', style: 'margin-top:8px' }, t.instructions),
      h('div', { class: 'muted small', style: 'margin-top:8px' }, [t.delivered ? 'Delivered' : 'Not delivered yet', t.seen ? 'seen' : 'not seen yet', t.submittedAt ? `handed in ${t.submittedAt}` : null].filter(Boolean).join(' · ')),
      t.note && !['completed', 'cancelled', 'excused'].includes(t.status) ? h('div', { class: 'muted', style: 'margin-top:6px' }, `“${t.note}”`) : null,
      t.submissions.map(submissionView),
      t.feedback.map(feedbackView),
      canOpen ? h('div', { class: 'actions' }, button('Open task', () => open({ type: 'assignment', id: t.assignmentId, focus: t.workId }), 'ghost sm')) : null));
}

DETAIL.student = async ({ studentId, subject: preset }) => {
  const coordinator = role() === 'coordinator';
  const base = `/${coordinator ? 'coordinator' : 'teacher'}/students/${studentId}`;
  const ui = { subject: preset ?? null, view: 'tasks', filter: 'all', rec: null, tasks: [], more: false, events: null, next: null, renaming: false };
  const qs = (extra = {}) => {
    const q = new URLSearchParams(extra);
    if (coordinator && ui.subject != null) q.set('subject', ui.subject); // the coordinator can narrow to one subject; a teacher's view is already theirs
    const text = q.toString();
    return text ? `?${text}` : '';
  };
  const loadTasks = async (more = false) => {
    const r = await api(`${base}/tasks${qs(more ? { offset: ui.tasks.length } : {})}`);
    ui.tasks = more ? [...ui.tasks, ...r.tasks] : r.tasks;
    ui.more = r.more;
  };
  const loadEvents = async (more = false) => {
    const r = await api(`${base}/activity${qs(more && ui.next ? { before: ui.next } : {})}`);
    ui.events = more ? [...(ui.events ?? []), ...r.events] : r.events;
    ui.next = r.next;
  };
  [ui.rec] = await Promise.all([api(`${base}/record${qs()}`), loadTasks()]);

  const head = h('div');
  const body = h('div');
  const side = h('div', { class: 'stack' });
  const switchSubject = async (value) => {
    ui.subject = value;
    ui.events = null;
    try {
      [ui.rec] = await Promise.all([api(`${base}/record${qs()}`), loadTasks()]);
      if (ui.view === 'history') await loadEvents();
    } catch (err) { toast(err.message); }
    drawHead();
    drawSide();
    drawBody();
  };

  const drawHead = () => {
    const { person: p, summary: s, subjects } = ui.rec;
    const standing = p.state === 'active' ? (p.linked ? chip('Joined', 'green') : chip('Not joined', 'grey')) : p.state === 'inactive' ? chip('Inactive', 'amber') : chip('Transferred', 'blue');
    const notStarted = Math.max(0, s.total - s.done - s.toReview - s.working - s.stuck);
    fill(head,
      h('section', { class: 'hero' },
        h('div', { class: 'row', style: 'justify-content:flex-start;gap:14px' }, avatar(p.name, 'lg'),
          h('div', null, h('h2', null, p.name), h('p', null, p.className ? `Class ${p.className}` : p.state === 'transferred' ? 'Transferred' : 'Not in a section'))),
        h('div', { class: 'chips' }, standing, ui.subject != null ? chip(ui.subject || 'Other work') : null)),
      coordinator && subjects.length > 1
        ? h('div', { class: 'seg filters', style: 'margin-top:12px' }, [[null, 'All subjects'], ...subjects.map((x) => [x, x || 'Other work'])].map(([value, label]) =>
          h('button', { type: 'button', class: value === ui.subject ? 'on' : '', onclick: () => switchSubject(value) }, label)))
        : null,
      h('div', { class: 'card', style: 'margin-top:14px' },
        s.total
          ? [bar([[s.done, 'green', 'done'], [s.toReview, 'amber', 'to review'], [s.working, 'blue', 'working'], [s.stuck, 'red', 'stuck'], [notStarted, 'grey', 'not started']], s.total),
            legend([[s.done, 'green', 'done'], [s.toReview, 'amber', 'to review'], [s.working, 'blue', 'working'], [s.stuck, 'red', 'stuck'], [notStarted, 'grey', 'not started']]),
            miniStats([[s.total, 'tasks'], [s.overdue, 'overdue'], [s.late, 'handed in late'], ...(s.catchUp ? [[s.catchUp, 'to catch up']] : [])])]
          : h('div', { class: 'muted' }, 'No tasks yet.')));
  };

  /** The coordinator's: the name as it is, and a way to correct it, in place so the subject and the tab she is reading stay. */
  const renameBox = (p) => {
    if (!ui.renaming) return h('div', { class: 'actions' }, button('Rename', () => { ui.renaming = true; drawSide(); }, 'ghost sm'));
    return h('div', { class: 'panel' }, renameForm(p.name, async (name) => {
      const r = await api(`${base}/rename`, { method: 'POST', body: { name } });
      ui.renaming = false;
      ui.rec.person.name = r.name;
      if (state.detail) state.detail.name = r.name;
      ui.events = null;
      toast(`Now ${r.name}`);
      await refreshMe();
      chrome();
      if (ui.view === 'history') { try { await loadEvents(); } catch (err) { toast(err.message); } }
      drawHead();
      drawSide();
      drawBody();
    }, RENAME_NOTE), h('div', { class: 'actions' }, button('Cancel', () => { ui.renaming = false; drawSide(); }, 'ghost sm')));
  };

  const about = () => {
    const { person: p, stays, move } = ui.rec;
    const kv = (k, v) => (v ? h('div', { class: 'kv' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)) : null);
    return h('div', { class: 'card' },
      h('h3', null, 'About'),
      kv('Section', p.className ?? (p.state === 'transferred' ? 'Transferred' : 'None right now')),
      kv('In the section since', p.enrolledAt),
      kv('On the bot', p.linked ? `Joined ${p.linkedAt ?? ''}`.trim() : 'Not joined yet'),
      kv('Added to the school', p.addedAt),
      p.teachers.length && !(coordinator && ui.rec.bySubject?.length) ? kv('Teachers', h('div', null, p.teachers.map((t) => h('div', null, [t.subject, t.name].filter(Boolean).join(' · '))))) : null,
      p.transfer ? kv('Transferred', [shortDay(p.transfer.on), p.transfer.note].filter(Boolean).join(' · ')) : null,
      p.invite ? [kv('Invite code', h('span', { class: 'pre' }, p.invite.code)), h('div', { class: 'actions' }, button('Copy invite link', () => copy(p.invite.link), 'ghost sm'))] : null,
      coordinator ? renameBox(p) : null,
      stays.length > 1 ? kv('Sections so far', h('div', null, stays.map((x) => h('div', null, `${x.className}: ${x.from} → ${x.to ?? 'now'}`)))) : null,
      move ? h('details', { style: 'margin-top:10px' },
        h('summary', null, move.back ? `Back in ${move.to} · ${move.at}` : `Moved in from ${move.from} · ${move.at}`),
        move.given.length ? [h('div', { class: 'muted', style: 'margin-top:6px' }, 'Put on their list to catch up:'), h('div', { class: 'quick' }, move.given.map((g) => chip(g.title, 'blue')))] : null,
        move.skipped.length ? [h('div', { class: 'muted', style: 'margin-top:6px' }, 'Left out, looks like work they already did:'), h('div', { class: 'quick' }, move.skipped.map((g) => chip(g.title, 'grey')))] : null) : null);
  };

  /** The coordinator's: each subject the student is in, who teaches it, and how they are doing in it. Tap one to read only that subject. */
  const subjectsCard = () => {
    const lines = ui.rec.bySubject ?? [];
    if (!coordinator || !lines.length) return null;
    return h('div', { class: 'card' },
      h('h3', null, 'Subjects and teachers'),
      lines.map((l) => {
        const look = subjectLook(l.subject);
        const notStarted = Math.max(0, l.total - l.done - l.toReview - l.working - l.stuck);
        const on = ui.subject === l.subject;
        return h('button', { type: 'button', class: `subject-row ${on ? 'on' : ''}`, 'aria-pressed': String(on), style: `--h:${look.hue}`, onclick: () => switchSubject(on ? null : l.subject) },
          h('span', { class: 'badge', 'aria-hidden': 'true' }, look.emoji),
          h('div', { class: 'grow' },
            h('div', { class: 'row' }, h('span', { class: 'who' }, l.subject || 'Other work'), l.teacher ? h('span', { class: 'muted small' }, l.teacher) : chip('No teacher right now', 'amber')),
            l.total
              ? [bar([[l.done, 'green', 'done'], [l.toReview, 'amber', 'to review'], [l.working, 'blue', 'working'], [l.stuck, 'red', 'stuck'], [notStarted, 'grey', 'not started']], l.total),
                h('div', { class: 'muted small' }, [`${l.done} of ${l.total} done`, l.toReview ? `${l.toReview} to review` : null, l.stuck ? `${l.stuck} stuck` : null, l.overdue ? `${l.overdue} overdue` : null].filter(Boolean).join(' · '))]
              : h('div', { class: 'muted small' }, 'No tasks yet')));
      }),
      h('p', { class: 'muted small' }, ui.subject != null ? 'Showing one subject. Tap it again to see them all.' : 'Tap a subject to read only its tasks and history.'));
  };
  const drawSide = () => side.replaceChildren(...[subjectsCard(), about()].filter(Boolean));

  const taskNodes = () => {
    const rows = ui.tasks.filter((t) => ui.filter === 'all' || (ui.filter === 'open' ? ACTIVE.includes(t.status) : t.status === ui.filter));
    return [
      h('div', { class: 'seg filters', style: 'margin:8px 0' }, TASK_FILTERS.map(([key, label]) => h('button', { type: 'button', class: ui.filter === key ? 'on' : '', onclick: () => { ui.filter = key; drawBody(); } }, label))),
      rows.length ? h('div', { class: 'stack' }, rows.map((t) => recordTask(t, { canOpen: role() === 'teacher' }))) : h('div', { class: 'card' }, emptyState('📭', ui.tasks.length ? 'Nothing in this list.' : 'No tasks yet.')),
      ui.more ? h('div', { class: 'actions' }, button('Show more tasks', async () => { await loadTasks(true); drawBody(); }, 'ghost')) : null,
    ];
  };

  const historyNodes = () => {
    if (!ui.events?.length) return h('div', { class: 'card' }, emptyState('🕑', 'Nothing recorded yet.'));
    const days = new Map();
    for (const e of ui.events) { const day = dayLabel(e.iso); days.set(day, [...(days.get(day) ?? []), e]); }
    return [
      ...[...days].map(([day, list]) => [sectionTitle(day, list.length), h('div', { class: 'card' }, list.map(eventRow))]),
      ui.next ? h('div', { class: 'actions' }, button('Show earlier', async () => { await loadEvents(true); drawBody(); }, 'ghost')) : null,
    ];
  };

  const drawBody = () => {
    body.replaceChildren(
      h('div', { class: 'seg', style: 'margin:0 0 4px' }, [['tasks', 'Tasks'], ['history', 'Everything they did']].map(([key, label]) =>
        h('button', {
          type: 'button', class: ui.view === key ? 'on' : '',
          onclick: async () => {
            ui.view = key;
            if (key === 'history' && ui.events == null) { try { await loadEvents(); } catch (err) { toast(err.message); } }
            drawBody();
          },
        }, label))),
      ...[ui.view === 'history' ? historyNodes() : taskNodes()].flat(Infinity).filter(Boolean));
  };

  drawHead();
  drawSide();
  drawBody();
  return [
    backLink(),
    head,
    h('div', { class: 'record-grid' }, side, body),
    coordinator ? h('p', { class: 'muted small note-line' }, 'Their work is read-only here. Each time a record is opened, it is logged.') : null,
  ];
};

// ---- a section's students, for the coordinator ----
/** One section as tiles: in every subject (or one), or, through a teacher, exactly as that teacher sees it. */
DETAIL.section = async ({ classId, className, as, teacherName, filter }) => {
  const ui = { mode: as ? 'teacher' : 'all', subject: null, filter: filter ?? 'all', q: '' };
  const load = async () => {
    if (ui.mode === 'teacher') {
      const r = await api(`/teacher/students?class=${classId}&as=${as}`);
      return { students: r.classes[0]?.students ?? [], subjects: r.classes[0]?.subjects ?? [] };
    }
    const r = await api(`/coordinator/classes/${classId}/students${ui.subject != null ? `?subject=${encodeURIComponent(ui.subject)}` : ''}`);
    return { students: r.students, subjects: r.subjects };
  };
  let data = await load();
  const holder = h('div');
  const draw = () => {
    // The subject a record opens on: the teacher's own, or the one picked.
    const subject = ui.mode === 'teacher' ? (data.subjects.length === 1 ? data.subjects[0] : null) : ui.subject;
    const switchTo = async (mode, picked = null) => {
      ui.mode = mode; ui.subject = picked; ui.filter = 'all';
      try { data = await load(); } catch (err) { toast(err.message); }
      draw();
    };
    fill(holder,
      h('section', { class: 'hero' },
        h('h2', null, `👥 Class ${className}`),
        h('p', null, ui.mode === 'teacher' ? `As ${teacherName} sees it: their subject only.` : ui.subject != null ? `${ui.subject || 'Other work'} only.` : 'Every subject.'),
        h('div', { class: 'chips' }, chip(plural(data.students.length, 'student')))),
      as ? h('div', { class: 'seg filters', style: 'margin-top:12px' },
        h('button', { type: 'button', class: ui.mode === 'teacher' ? 'on' : '', onclick: () => switchTo('teacher') }, `As ${teacherName?.split(' ')[0] ?? 'the teacher'} sees it`),
        h('button', { type: 'button', class: ui.mode === 'all' ? 'on' : '', onclick: () => switchTo('all') }, 'All subjects')) : null,
      ui.mode === 'all' && data.subjects.length > 1
        ? h('div', { class: 'seg filters', style: 'margin-top:12px' }, [[null, 'Every subject'], ...data.subjects.map((x) => [x, x])].map(([value, label]) =>
          h('button', { type: 'button', class: value === ui.subject ? 'on' : '', onclick: () => switchTo('all', value) }, label))) : null,
      ...studentGrid(data.students, ui, (x) => openStudent({ studentId: x.studentId, name: x.name, subject }), { empty: 'No students in this section yet.' }));
  };
  draw();
  return [backLink(), holder];
};

// ---------------------------------------------------------------- student ---
const CLOSED = 'This one is already submitted or closed.';
const STEPS = ['Sent', 'Seen', 'Working', 'Handed in', 'Done'];

/** Where a piece of work is, as five dots. Stuck and redo take the third dot's place in red or amber. */
function stepper(status) {
  if (['cancelled', 'excused'].includes(status)) return null;
  const at = { assigned: 0, acknowledged: 1, in_progress: 2, blocked: 2, needs_revision: 2, submitted: 3, completed: 4 }[status] ?? 0;
  const labels = status === 'blocked' ? ['Sent', 'Seen', 'Stuck', 'Handed in', 'Done'] : status === 'needs_revision' ? ['Sent', 'Seen', 'Redo', 'Handed in', 'Done'] : STEPS;
  const tone = status === 'blocked' ? 'red' : status === 'needs_revision' ? 'amber' : '';
  return h('ol', { class: 'steps', 'aria-label': 'How far along' }, labels.map((l, i) => h('li', { class: i < at || status === 'completed' ? 'done' : i === at ? `now ${tone}` : '' }, l)));
}

function workCard(w, actions, { feature = false, expanded = false, isNew = false } = {}) {
  const look = subjectLook(w.subject);
  const noteBox = h('textarea', { placeholder: 'What is confusing?', hidden: true });
  const answerBox = h('textarea', { placeholder: 'Type your answer (or just add a photo or file)' });
  const answerFiles = attachPicker({ label: '📷 Add a photo or file' });
  const answerArea = h('div', { hidden: true }, answerBox, answerFiles.node);
  const requestId = uid();
  const act = (action, note) => api(`/student/work/${w.workId}/action`, { method: 'POST', body: { action, ...(note ? { note } : {}) } });
  const done = async (msg) => { toast(msg); await show(); };
  const due = dueIn(w.dueAt);
  const catchUp = w.catchUp && !['completed', 'cancelled', 'excused', 'submitted'].includes(w.status);
  const next = w.status === 'assigned' ? 'ack' : w.status === 'acknowledged' ? 'work' : 'answer';
  return h('details', { class: `card work ${feature ? 'feature' : ''}`, style: `--h:${look.hue}`, open: expanded || feature },
    h('summary', null,
      h('span', { class: 'badge', 'aria-hidden': 'true' }, look.emoji),
      h('div', { class: 'grow' }, h('h3', null, w.title, isNew ? h('span', { class: 'a-new' }, 'NEW') : null), h('div', { class: 'muted' }, [w.subject, w.teacher].filter(Boolean).join(' · '))),
      ['completed', 'cancelled', 'excused', 'submitted'].includes(w.status) ? chip(w.statusLabel, STATUS_COLOUR[w.status]) : catchUp ? chip('Catch up', 'amber') : chip(due.text, due.tone),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '⌄')),
    h('div', { class: 'body' },
      h('div', { class: 'muted' }, [w.topic ? `Topic: ${w.topic}` : null, `Due ${w.due}`].filter(Boolean).join(' · ')),
      catchUp ? h('div', { class: 'muted' }, 'This was set before you joined your class, so it is not late. Do what you can; your teacher will help you plan.') : null,
      h('div', { class: 'pre', style: 'margin-top:8px' }, w.instructions),
      fileList(w.files),
      stepper(w.status),
      w.submissions.map(submissionView),
      w.feedback.map(feedbackView),
      actions ? [
        noteBox, answerArea,
        h('div', { class: 'actions' },
          w.status === 'assigned' ? button('Got it ✅', async () => done((await act('acknowledge')).ok ? 'Noted' : 'Already noted'), next === 'ack' ? '' : 'ghost') : null,
          !['submitted', 'in_progress'].includes(w.status) ? button('Working on it ✍️', async () => done((await act('progress')).ok ? 'Good going' : CLOSED), next === 'work' ? '' : 'ghost') : null,
          w.status !== 'submitted' ? button("I'm stuck 🙋", async () => {
            if (noteBox.hidden) { noteBox.hidden = false; noteBox.focus(); return toast('Say what is confusing, then tap again.'); }
            return done((await act('block', noteBox.value.trim())).ok ? 'Your teacher has been told' : CLOSED);
          }, 'ghost') : null,
          button(w.status === 'submitted' ? 'Add more' : 'Hand in an answer', async () => {
            if (answerArea.hidden) { answerArea.hidden = false; answerBox.focus(); return; }
            if (answerFiles.busy()) return toast(STILL_SENDING);
            if (!answerBox.value.trim() && !answerFiles.ids().length) return toast('Type your answer, or add a photo or file.');
            const { result } = await api(`/student/work/${w.workId}/submit`, { method: 'POST', body: { text: answerBox.value.trim(), attachmentIds: answerFiles.ids(), requestId } });
            return done(result === 'closed' ? CLOSED : result === 'duplicate' ? 'You already sent that' : 'Handed in ✅');
          }, next === 'answer' ? '' : 'ghost')),
      ] : null));
}

/** Made inactive or transferred: no section, nothing owed, and nothing to show but why. */
const inactiveView = (me) => [
  h('section', { class: 'hero' }, h('h2', null, `Hi ${me.name.split(' ')[0]} 👋`), h('p', null, 'Your account is not active at school right now.')),
  h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('🏫', 'You have no work to do for now. If this looks wrong, please ask the school coordinator.')),
];

VIEWS['student.todo'] = async () => {
  const me = state.me.students.find((s) => s.studentId === hatId());
  if (me?.inactive) return inactiveView(me);
  const { todo, done } = await api(`/student/${hatId()}/work`);
  const first = me?.name.split(' ')[0] ?? '';
  const waiting = done.filter((w) => w.status === 'submitted');
  // The last week: what is still to do, and what was handed in.
  const weekAgo = Date.now() - 7 * 86400000;
  const recent = done.filter((w) => !['cancelled', 'excused'].includes(w.status) && new Date(w.dueAt).getTime() >= weekAgo);
  const handedIn = recent.filter((w) => ['submitted', 'completed'].includes(w.status)).length;
  const total = todo.length + recent.length;
  const pct = total ? Math.round((100 * handedIn) / total) : 0;
  const soonest = todo[0] && !todo[0].catchUp ? dueIn(todo[0].dueAt) : null;

  return [
    h('section', { class: 'hero' }, h('div', { class: 'hero-row' },
      h('div', null,
        h('h2', null, `${greeting()}, ${first} 👋`),
        h('p', null, todo.length ? `${plural(todo.length, 'thing')} to do.${soonest ? ` Next one is ${soonest.text}.` : ''}` : 'Nothing due. Nice work! 🎉'),
        h('div', { class: 'chips' }, me?.className ? chip(`Class ${me.className}`) : null, waiting.length ? chip(`${waiting.length} waiting for your teacher`) : null)),
      total ? h('div', { class: 'ring', style: `--p:${pct}`, role: 'img', 'aria-label': `${handedIn} of ${total} handed in this week` }, h('b', null, h('div', null, `${handedIn}/${total}`, h('small', null, 'handed in')))) : null)),
    todo.length ? [sectionTitle('⭐ Up next'), workCard(todo[0], true, { feature: true })] : h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('🎉', 'Nothing due right now. Enjoy your free time!')),
    todo.length > 1 ? [sectionTitle('Coming up', todo.length - 1), h('div', { class: 'stack' }, todo.slice(1).map((w) => workCard(w, true)))] : null,
    waiting.length ? [sectionTitle('📨 Sent, waiting for your teacher', waiting.length), h('div', { class: 'stack' }, waiting.map((w) => workCard(w, true)))] : null,
    todo.length ? h('div', { class: 'card muted', style: 'margin-top:14px' }, `To hand in a photo or PDF here, open a task and tap “Hand in an answer”. Voice notes go in the Telegram chat${tg?.close ? '. ' : '.'}`,
      tg?.close ? button('Go to chat', async () => tg.close(), 'ghost sm') : null) : null,
  ];
};

/** What a student keeps of finished work: a line in a log. The task, their answer and the feedback stay with their teachers. */
const logLine = (w) => h('div', { class: 'event' }, h('span', { class: 'dot done', 'aria-hidden': 'true' }),
  h('div', { class: 'grow' },
    h('div', { class: 'row' }, h('div', { style: 'font-weight:700' }, w.title), h('span', { class: 'muted when' }, w.doneAt)),
    h('div', { class: 'muted' }, [w.subject, w.statusLabel].filter(Boolean).join(' · ')),
    // The teacher's written feedback stays for a week after the work was checked; the server stops sending it after that.
    w.feedback?.length ? [w.feedback.map(feedbackView), h('div', { class: 'muted small' }, `Feedback from ${w.teacher ?? 'your teacher'} stays here until ${w.feedbackUntil}.`)] : null));

VIEWS['student.done'] = async () => {
  const { done, finished } = await api(`/student/${hatId()}/work`);
  const log = done.filter((w) => w.log);
  return [
    h('section', { class: 'hero' },
      h('h2', null, '✅ Done'),
      h('p', null, finished.total ? `You have finished ${plural(finished.total, 'task')}. Nice work!` : 'Work your teacher has checked will be listed here.'),
      finished.bySubject.length > 1 ? h('div', { class: 'chips' }, finished.bySubject.map((x) => chip(`${x.subject || 'Other work'} · ${x.n}`))) : null),
    log.length ? [sectionTitle('Log', log.length), h('div', { class: 'card' }, log.map(logLine))] : h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('🌟', 'Nothing finished yet.')),
    h('p', { class: 'muted small note-line' }, 'Your teacher’s feedback stays here for a week after the work is checked, and it came to you in the chat too. After that the log keeps the title and the date; your teacher keeps the rest.'),
  ];
};

/** One subject as a tile: who teaches it, what is waiting, and the number of things that need them. */
function subjectTile(t) {
  const look = subjectLook(t.subject);
  const due = t.next ? dueIn(t.next.dueAt) : null;
  const status = t.open ? [plural(t.open, 'thing') + ' to do', t.overdue ? h('span', { class: 's-late' }, ` · ${t.overdue} overdue`) : null, t.catchUp ? ` · ${t.catchUp} to catch up` : null]
    : t.waiting ? `${t.waiting} waiting for your teacher` : t.done ? 'All caught up ✓' : 'Nothing yet';
  return h('button', {
    type: 'button', class: `subject ${t.alerts ? 'has' : ''}`, style: `--h:${look.hue}`,
    'aria-label': `${t.label}${t.teacher ? `, ${t.teacher}` : ''}${t.alerts ? `, ${plural(t.alerts, 'alert')}` : ''}`,
    onclick: () => open({ type: 'subject', subject: t.subject, label: t.label, teacher: t.teacher }),
  },
    h('span', { class: 's-top' }, h('span', { class: 's-ico', 'aria-hidden': 'true' }, look.emoji), t.alerts ? h('span', { class: 's-num' }, badge(t.alerts)) : null),
    h('span', { class: 's-name' }, t.label),
    h('span', { class: `s-teacher ${t.teacher ? '' : 'none'}` }, t.teacher ?? 'No teacher right now'),
    h('span', { class: 's-status' }, status),
    due ? h('span', { class: 's-next', style: `--c:var(--${due.tone})` }, `Next: ${due.text}`) : null);
}

VIEWS['student.subjects'] = async (ctx) => {
  const me = state.me.students.find((s) => s.studentId === hatId());
  if (me?.inactive) return inactiveView(me);
  const { subjects, count, latest } = await api(`/student/${hatId()}/subjects`);
  ctx.count = count;
  const first = me?.name.split(' ')[0] ?? '';
  const open_ = subjects.reduce((n, t) => n + t.open, 0);
  const late = subjects.reduce((n, t) => n + t.overdue, 0);
  const busy = subjects.filter((t) => t.open).length;
  return [
    h('section', { class: 'hero' },
      h('h2', null, `${greeting()}, ${first} 👋`),
      h('p', null, open_ ? `${plural(open_, 'thing')} to do in ${plural(busy, 'subject')}.` : subjects.length ? 'Nothing due. Nice work! 🎉' : 'Your subjects will show up here.'),
      h('div', { class: 'chips' }, me?.className ? chip(`Class ${me.className}`) : null, late ? chip(`${late} overdue`) : null)),
    alertBar({ items: latest, count }, goStudent),
    subjects.length
      ? [sectionTitle('Your subjects', subjects.length), h('div', { class: 'subjects' }, subjects.map(subjectTile))]
      : h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('📚', 'No subjects yet. Your teachers’ tasks will show up here.')),
  ];
};

/** Open a subject: what is new in it, everything still to do, what is waiting, and what came back. */
DETAIL.subject = async ({ subject, label, teacher: named }, ctx) => {
  const id = hatId();
  const q = encodeURIComponent(subject ?? '');
  const [{ todo, done, finished: fin }, feed] = await Promise.all([api(`/student/${id}/work?subject=${q}`), api(`/alerts?for=student:${id}&subject=${q}`)]);
  ctx.count = feed.count;
  ctx.after = () => markRead(subject ?? '');
  const look = subjectLook(subject);
  // From a tile the teacher comes with it; from a notification it is read off the work.
  const teacher = named !== undefined ? named : [...todo, ...done].find((w) => w.teacher)?.teacher ?? null;
  const waiting = done.filter((w) => w.status === 'submitted');
  const finished = done.filter((w) => w.log);
  const doneCount = fin.bySubject.find((x) => (x.subject ?? '') === (subject ?? ''))?.n ?? 0;
  // A new task, an overdue one and one due soon are already cards below; the feed keeps what the cards cannot say.
  const onCards = ['new_task', 'overdue', 'due_soon'];
  const newTasks = new Set(feed.items.filter((i) => i.kind === 'new_task' && i.new).map((i) => i.workId));
  const fresh = feed.items.filter((i) => (i.new || i.action) && !onCards.includes(i.kind));
  const earlier = feed.items.filter((i) => !i.new && !i.action && !onCards.includes(i.kind));
  const late = todo.filter((w) => !w.catchUp && new Date(w.dueAt).getTime() < Date.now()).length;
  const catching = todo.filter((w) => w.catchUp).length;
  const shown = state.showAll ? finished : finished.slice(0, 5);
  return [
    backLink(),
    h('section', { class: 'hero', style: `--grad:linear-gradient(135deg, hsl(${look.hue} 62% 42%) 0%, hsl(${(look.hue + 40) % 360} 66% 52%) 120%)` },
      h('h2', null, `${look.emoji} ${label}`),
      h('p', null, teacher ? `Taught by ${teacher}` : 'No teacher for this subject right now'),
      h('div', { class: 'chips' }, todo.length ? chip(`${todo.length} to do`) : chip('Nothing to do'), late ? chip(`${late} overdue`) : null, catching ? chip(`${catching} to catch up`) : null, waiting.length ? chip(`${waiting.length} waiting for your teacher`) : null, doneCount ? chip(`${doneCount} done`) : null)),
    fresh.length ? [sectionTitle('🔔 What’s new', fresh.length), h('div', { class: 'stack' }, fresh.slice(0, 6).map((i) => alertRow(i)))] : null,
    todo.length
      ? [sectionTitle('✏️ To do', todo.length), h('div', { class: 'stack' }, todo.map((w, n) => workCard(w, true, { feature: n === 0, isNew: newTasks.has(w.workId) })))]
      : h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('🎉', `Nothing due in ${label} right now.`)),
    waiting.length ? [sectionTitle('📨 Sent, waiting for your teacher', waiting.length), h('div', { class: 'stack' }, waiting.map((w) => workCard(w, true)))] : null,
    finished.length ? [
      sectionTitle('✅ Done', doneCount || finished.length, finished.length > 5 ? h('button', { class: 'more', onclick: () => { state.showAll = !state.showAll; show(); } }, state.showAll ? 'Show fewer' : `Show all ${finished.length}`) : null),
      h('div', { class: 'card' }, shown.map(logLine)),
    ] : null,
    earlier.length ? h('details', { class: 'earlier' }, h('summary', null, `Earlier activity (${earlier.length})`), h('div', { class: 'stack' }, earlier.slice(0, 15).map((i) => alertRow(i)))) : null,
  ];
};

VIEWS['student.alerts'] = async (ctx) => {
  const me = state.me.students.find((s) => s.studentId === hatId());
  if (me?.inactive) return inactiveView(me);
  const list = await api(`/alerts?for=student:${hatId()}`);
  ctx.count = list.count;
  ctx.after = () => markRead();
  const subjects = [...new Set(list.items.map((i) => i.subject).filter(Boolean))].sort();
  const need = list.items.filter((i) => i.action).length;
  let only = null;
  const filters = h('div');
  const feed = h('div');
  const draw = () => {
    filters.replaceChildren(subjects.length > 1 ? filterChips(subjects, only, (v) => { only = v; draw(); }) : '');
    feed.replaceChildren(...[alertFeed(list.items.filter((i) => only == null || i.subject === only), goStudent,
      only ? `Nothing new in ${only}.` : 'Nothing yet. Tasks, reminders and feedback from your teachers will show up here.')].flat(Infinity).filter(Boolean));
  };
  draw();
  return [
    h('section', { class: 'hero' },
      h('h2', null, '🔔 Alerts'),
      h('p', null, need ? `${plural(need, 'thing')} waiting for you.` : list.items.length ? 'Nothing is waiting for you. 🎉' : 'Nothing yet.'),
      h('div', { class: 'chips' }, list.items.some((i) => i.new) ? chip(`${plural(list.items.filter((i) => i.new).length, 'new one')}`) : null)),
    filters,
    feed,
  ];
};

// ----------------------------------------------------------- coordinator ---
const miniStats = (pairs) => h('div', { class: 'mini-stats' }, pairs.map(([n, l]) => h('div', null, h('b', null, n), h('span', null, l))));

VIEWS['coordinator.classes'] = async (ctx) => {
  const [data, alerts] = await Promise.all([
    api(`/coordinator/schools/${hatId()}`),
    api(`/alerts?for=coordinator:${hatId()}`).catch(() => null), // the bar is a nicety
  ]);
  if (alerts) ctx.count = alerts.count;
  const name = h('input', { placeholder: 'e.g. 8C', maxLength: 20 });
  const students = data.classes.reduce((n, c) => n + c.students, 0);
  const joined = data.classes.reduce((n, c) => n + c.linked, 0);
  const behind = data.classes.filter((c) => c.fallingBehind);
  const talkTo = data.classes.reduce((n, c) => n + c.states.talk, 0);
  return [
    h('section', { class: 'hero' },
      h('h2', null, `${greeting()} 👋`),
      h('p', null, !data.classes.length ? 'No classes yet. Create the first one below.'
        : behind.length ? `${plural(behind.length, 'class', 'classes')} falling behind: ${behind.map((c) => c.name).join(', ')}.` : 'Every class is keeping up.'),
      h('div', { class: 'chips' }, chip(data.school.name), chip(`${joined} of ${students} students joined`), talkTo ? chip(`${plural(talkTo, 'student')} to talk to`) : null)),
    alertBar(alerts, goCoordinator),
    h('div', { class: 'cards', style: 'margin-top:14px' }, data.classes.map((c) => h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', null, `Class ${c.name}`), c.fallingBehind ? chip('Falling behind', 'red') : c.states.talk ? chip(`${c.states.talk} to talk to`, 'amber') : chip('On track', 'green')),
      c.teachers || !c.invited ? h('div', { class: 'muted', style: 'margin-top:4px' }, c.teachers ?? 'No teacher yet') : null,
      c.invited ? h('div', { class: 'muted' }, `Invited, not joined: ${c.invited}`) : null,
      c.students ? h('div', { style: 'margin-top:12px' }, bar([[c.linked, 'green', 'joined'], [c.students - c.linked, 'grey', 'not joined']], c.students)) : null,
      miniStats([[`${c.linked}/${c.students}`, 'joined'], [c.openTasks, 'open tasks'], [c.completionRate == null ? '—' : `${c.completionRate}%`, 'handed in*']]),
      // Each number is counted from the very list it opens (her Students tab).
      stateChips(c.states, (filter) => goStudents({ section: c.classId, filter })),
      h('div', { class: 'actions' },
        button('Students', () => goStudents({ section: c.classId })),
        button('Manage class', () => open({ type: 'class', schoolId: hatId(), classId: c.classId, name: c.name, classes: data.classes }), 'ghost'))))),
    data.classes.length ? h('p', { class: 'muted small', style: 'margin-top:10px' }, '* Share of work that fell due in the last 7 days and was handed in. “—” means nothing fell due.') : null,
    h('div', { class: 'card', style: 'margin-top:14px' }, h('h3', null, 'New class'), h('label', null, 'Name'), name, h('div', { class: 'actions' }, button('Create class', async () => {
      await api(`/coordinator/schools/${hatId()}/classes`, { method: 'POST', body: { name: name.value } });
      return show();
    }))),
  ];
};

DETAIL.class = async ({ classId, name, classes }) => {
  const { students } = await api(`/coordinator/classes/${classId}/roster`);
  const teacherName = h('input', { placeholder: 'Teacher name' });
  const subject = h('input', { placeholder: 'Subject' });
  const result = h('div', { class: 'muted pre' });
  const mover = (s) => {
    const others = classes.filter((c) => c.classId !== classId);
    if (!others.length) return null;
    const select = h('select', { class: 'field slim' }, h('option', { value: '' }, 'Move to…'), others.map((c) => h('option', { value: c.classId }, c.name)));
    select.addEventListener('change', async () => {
      if (!select.value) return;
      try { await api(`/coordinator/students/${s.studentId}/move`, { method: 'POST', body: { classId: Number(select.value) } }); toast(`${s.name} moved`); await show(); }
      catch (err) { toast(err.message); }
    });
    return select;
  };
  const joined = students.filter((s) => s.linked).length;
  return [
    backLink(),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', null, `Class ${name}`), chip(`${joined} of ${students.length} joined`, joined === students.length && joined ? 'green' : 'blue')),
      students.map((s) => rosterCard(s, [mover(s), button('Record', () => openStudent({ studentId: s.studentId, name: s.name }), 'ghost sm')])), addStudentsForm(classId)),
    h('div', { class: 'card' }, h('h3', null, 'Invite a teacher'), h('label', null, 'Name'), teacherName, h('label', null, 'Subject'), subject,
      h('div', { class: 'actions' }, button('Create invite', async () => {
        const r = await api(`/coordinator/classes/${classId}/teachers`, { method: 'POST', body: { name: teacherName.value, subject: subject.value } });
        result.textContent = `${r.code}\n${r.link}`;
        return copy(r.link);
      })), result),
  ];
};

// ------------------------------------------------- teachers, for the coordinator ---
// A tile for each teacher. Open one and it is that teacher's own home screen (the same four numbers and lists, read-only),
// then the sections they take, then each section's students, then the student: what a teacher sees, the coordinator sees.

function teacherCard(t) {
  const standing = t.state === 'inactive' ? chip(`Inactive since ${t.since}${t.backOn ? ` · back ${calDay(t.backOn)}` : ''}`, 'amber') : t.state === 'invited' ? chip('Invited, not joined', 'grey') : chip('Active', 'green');
  return h('div', { class: 'card tap', role: 'button', tabindex: '0', onclick: () => open({ type: 'teacher', tile: t }) },
    h('div', { class: 'row top-aligned' },
      h('div', { class: 'person' }, avatar(t.name), h('div', null, h('div', { class: 'who' }, t.name), h('div', { class: 'muted small' }, t.subjects.join(', ') || 'Teacher'))),
      standing),
    h('div', { class: 'quick' }, t.classes.map((c) => chip(`${c.className}${t.subjects.length > 1 && c.subject ? ` ${c.subject}` : ''}${c.covering ? ' · covering' : ''}`, c.covering ? 'amber' : 'blue'))),
    t.state === 'active'
      ? miniStats([[t.students, 'students'], [t.openTasks, 'open tasks'], [t.toReview, 'to review'], [t.stuck, 'stuck'], [t.overdue, 'overdue'], [t.lastActive ? ago(t.lastActiveIso) : '—', 'last active']])
      : h('div', { class: 'muted small', style: 'margin-top:8px' }, `${plural(t.students, 'student')} in ${plural(t.classes.length, 'section')}`));
}

VIEWS['coordinator.teachers'] = async () => {
  const { teachers } = await api(`/coordinator/schools/${hatId()}/teachers`);
  const active = teachers.filter((t) => t.state === 'active');
  const covering = teachers.reduce((n, t) => n + t.classes.filter((c) => c.covering).length, 0);
  const away = teachers.filter((t) => t.state === 'inactive').length;
  const invited = teachers.filter((t) => t.state === 'invited').length;
  return [
    h('section', { class: 'hero' },
      h('h2', null, '🧑‍🏫 Teachers'),
      h('p', null, teachers.length ? 'Tap a teacher to see their sections and every student in them.' : 'No teacher has joined yet.'),
      h('div', { class: 'chips' }, chip(`${plural(active.length, 'teacher')} teaching`), covering ? chip(`${covering} covering`) : null, away ? chip(`${away} inactive`) : null, invited ? chip(`${invited} invited`) : null)),
    teachers.length ? h('div', { class: 'cards', style: 'margin-top:14px' }, teachers.map(teacherCard))
      : h('div', { class: 'card', style: 'margin-top:14px' }, emptyState('🧑‍🏫', 'No teacher has joined yet. Add one under People → Teachers.')),
  ];
};

// ---------------------------------------------------------------- every student, for the coordinator ---
// All of the school's students A to Z, each with their section and where they stand, and four ways to narrow the list: a name,
// the class and section, the subject, and how they are doing. Where they stand is worked out by the rules of a teacher's home
// screen over every subject, so the chips here, the numbers on a class card and a teacher's own list are the same people.
// A tap opens the student: their subjects and who teaches them, their tasks, and everything they did. Read-only.
const everyone = { q: '', grade: null, section: null, subject: null, filter: 'all', sort: 'az', shown: 60 };

/** Her Students tab with a section and a status already chosen (from a class card). */
const goStudents = (patch = {}) => {
  Object.assign(everyone, { q: '', grade: null, section: null, subject: null, filter: 'all', sort: 'az', shown: 60 }, patch);
  state.tab = 'students';
  home();
  return show();
};

/** Most in need first: the order of the home screen. */
const ATTENTION = { talk: 0, review: 1, quiet: 2, notjoined: 3, new: 4, ontrack: 5 };

VIEWS['coordinator.students'] = async () => {
  const { sections, subjects, students } = await api(`/coordinator/schools/${hatId()}/students${everyone.subject != null ? `?subject=${encodeURIComponent(everyone.subject)}` : ''}`);
  const grades = [...new Set(sections.map((x) => x.grade))];
  if (everyone.grade != null && !grades.includes(everyone.grade)) everyone.grade = null;
  if (everyone.section != null && !sections.some((x) => x.classId === everyone.section)) everyone.section = null;
  if (everyone.subject != null && !subjects.includes(everyone.subject)) everyone.subject = null;

  const holder = h('div');
  // The list under the filters is all that changes while she types, so it is drawn on its own. The search box is never taken
  // out of the page and put back: that drops the cursor (and on a phone the keyboard) after every letter.
  const list = h('div');
  const search = h('input', { type: 'search', placeholder: 'Find a student', value: everyone.q, autocomplete: 'off', 'aria-label': 'Find a student' });
  search.addEventListener('input', () => { everyone.q = search.value.trim(); everyone.shown = 60; drawList(); });
  const pickRow = (label, options, value, pick) => h('div', { class: 'pickrow' },
    h('span', { class: 'pick-label' }, label),
    h('div', { class: 'seg filters' }, options.map(([key, text]) => h('button', { type: 'button', class: key === value ? 'on' : '', 'aria-pressed': String(key === value), onclick: () => pick(key) }, text))));

  const inScope = () => students.filter((x) => (everyone.grade == null || x.grade === everyone.grade) && (everyone.section == null || x.classId === everyone.section));

  /** The students who match the name and the chosen filters, with "show more" and the count under them. */
  const drawList = () => {
    let rows = inScope().filter((x) => (everyone.filter === 'all' || IS[everyone.filter](x)) && (!everyone.q || x.name.toLowerCase().includes(everyone.q.toLowerCase())));
    if (everyone.sort === 'attention') rows = [...rows].sort((a, b) => ATTENTION[a.state] - ATTENTION[b.state] || b.stuck - a.stuck || a.name.localeCompare(b.name));
    const page = rows.slice(0, everyone.shown);
    const tiles = [];
    let letter = '';
    for (const x of page) {
      const first = x.name.trim()[0]?.toUpperCase() ?? '#';
      if (everyone.sort === 'az' && first !== letter) { letter = first; tiles.push(h('div', { class: 'letter', 'aria-hidden': 'true' }, first)); }
      tiles.push(studentTile(x, (t) => openStudent({ studentId: t.studentId, name: t.name, subject: everyone.subject }), { showSection: true }));
    }
    fill(list,
      rows.length ? h('div', { class: 'sgrid' }, tiles) : h('div', { class: 'card', style: 'margin-top:12px' }, emptyState('🔍', students.length ? 'No one matches.' : 'No students yet.')),
      rows.length > page.length ? h('div', { class: 'actions center' }, button(`Show ${Math.min(60, rows.length - page.length)} more`, () => { everyone.shown += 60; drawList(); }, 'ghost')) : null,
      rows.length ? h('p', { class: 'muted small note-line' }, `${plural(rows.length, 'student')} shown. Read-only. Each time a record is opened, it is logged.`) : null);
  };

  /** The whole page, for when a filter changes. Typing only redraws the list (above). */
  const draw = () => {
    const scoped = inScope();
    const count = (key) => (key === 'all' ? scoped.length : scoped.filter(IS[key]).length);
    const sectionsShown = sections.filter((x) => everyone.grade == null || x.grade === everyone.grade);
    const joined = scoped.filter((x) => x.linked).length;
    const parts = [
      h('section', { class: 'hero' },
        h('h2', null, '🧑‍🎓 Students'),
        h('p', null, students.length ? 'Everyone in the school, A to Z. Tap a student for their subjects, tasks and everything they did.' : 'No students yet. Add them under People.'),
        h('div', { class: 'chips' }, chip(plural(scoped.length, 'student')), chip(`${joined} joined`), everyone.subject != null ? chip(everyone.subject) : chip('Every subject'))),
      students.length ? h('div', { class: 'card filters-card' },
        h('div', { class: 'toolbar' }, search),
        grades.length > 1 ? pickRow('Class', [[null, 'All'], ...grades.map((g) => [g, g])], everyone.grade, (g) => { everyone.grade = g; if (everyone.section != null && !sections.some((x) => x.classId === everyone.section && (g == null || x.grade === g))) everyone.section = null; everyone.shown = 60; draw(); }) : null,
        sectionsShown.length > 1 ? pickRow('Section', [[null, 'All'], ...sectionsShown.map((x) => [x.classId, x.name])], everyone.section, (id) => { everyone.section = id; everyone.shown = 60; draw(); }) : null,
        subjects.length ? pickRow('Subject', [[null, 'Every subject'], ...subjects.map((x) => [x, x])], everyone.subject, (v) => { everyone.subject = v; everyone.shown = 60; show(); }) : null,
        pickRow('Show', FILTERS.filter(([key]) => key === 'all' || count(key) || everyone.filter === key).map(([key, label]) => [key, `${label} ${count(key)}`]), everyone.filter, (key) => { everyone.filter = key; everyone.shown = 60; draw(); }),
        pickRow('Order', [['az', 'A to Z'], ['attention', 'Needs attention first']], everyone.sort, (key) => { everyone.sort = key; draw(); })) : null,
      list,
    ];
    holder.replaceChildren(...parts.filter(Boolean));
    drawList();
  };
  draw();
  return holder;
};

DETAIL.teacher = async ({ tile: first }) => {
  let t = first;
  let triage = null;
  let states = {};
  if (first.state === 'active' && first.staffId) {
    const r = await api(`/coordinator/teachers/${first.staffId}/overview`);
    if (r.teacher) t = r.teacher;
    triage = r.triage;
    states = r.states ?? {};
  }
  const as = triage ? t.staffId : null;
  // Opened on this teacher's subject when they have just one; she can widen it to every subject on the record.
  const subject = t.subjects.length === 1 ? t.subjects[0] : null;
  const listOf = (bucket) => () => open({ type: 'bucket', bucket, as, subject, teacherName: t.name });
  const sectionCard = (c) => h('div', { class: 'card' },
    h('div', { class: 'row' }, h('h3', null, `Class ${c.className}`), c.covering ? chip('Covering', 'amber') : c.subject ? chip(c.subject, 'blue') : null),
    c.covering ? h('div', { class: 'muted small' }, `${c.subject}${c.coveringFor ? `, standing in for ${c.coveringFor}` : ''}${c.until ? ` · until ${calDay(c.until)}` : ''}`) : null,
    miniStats(triage ? [[`${c.joined}/${c.students}`, 'joined'], [c.openTasks, 'open tasks']] : [[`${c.joined}/${c.students}`, 'joined']]),
    // Counted from the list each one opens, as this teacher has it.
    states[c.classId] ? stateChips(states[c.classId], (filter) => open({ type: 'section', classId: c.classId, className: c.className, as: as ?? undefined, teacherName: t.name, filter })) : null,
    h('div', { class: 'actions' }, button('Students', () => open({ type: 'section', classId: c.classId, className: c.className, as: as ?? undefined, teacherName: t.name }))));

  return [
    backLink(),
    h('section', { class: 'hero' },
      h('div', { class: 'row', style: 'justify-content:flex-start;gap:14px' }, avatar(t.name, 'lg'),
        h('div', null, h('h2', null, t.name), h('p', null, [t.subjects.join(', ') || 'Teacher', plural(t.students, 'student'), plural(t.classes.length, 'section')].join(' · ')))),
      h('div', { class: 'chips' },
        t.state === 'inactive' ? chip(`Inactive since ${t.since}`) : t.state === 'invited' ? chip('Invited, not joined') : chip('Active'),
        t.lastActive ? chip(`Last active ${ago(t.lastActiveIso)}`) : t.state === 'active' ? chip('Has not opened the app yet') : null)),
    triage
      ? h('div', { class: 'tiles' },
        tile(triage.needsYou.length, 'to talk to', '🗣️', 'red', triage.needsYou.length > 0, listOf('talk')), tile(triage.toReview.length, 'to review', '📝', 'amber', triage.toReview.length > 0, listOf('review')),
        tile(triage.onTrack, 'on track', '✅', 'green', false, listOf('track')), tile(triage.notJoined.length, 'not joined yet', '📵', 'grey', false, listOf('notjoined')))
      : h('div', { class: 'card', style: 'margin-top:14px' },
        t.state === 'inactive'
          ? [h('p', null, `Inactive since ${t.since}${t.backOn ? `, expected back ${calDay(t.backOn)}` : ''}. Their sections are below; the students in them wait for a teacher or are with whoever covers the subject.`),
            h('div', { class: 'actions' }, button('Manage in People', () => { peopleUi.sub = 'teachers'; state.tab = 'people'; home(); return show(); }, 'ghost sm'))]
          : [h('p', null, 'Invited, has not joined yet. They get a home screen like this one as soon as they do.'),
            t.invite ? h('div', { class: 'actions' }, h('span', { class: 'muted pre small' }, t.invite.code), button('Copy invite link', () => copy(t.invite.link), 'ghost sm')) : null]),
    sectionTitle('Sections', t.classes.length),
    t.classes.length ? h('div', { class: 'cards' }, t.classes.map(sectionCard)) : h('div', { class: 'card' }, emptyState('🏫', 'No section yet.')),
    triage?.needsYou.length ? [
      sectionTitle('🗣️ Talk to first', triage.needsYou.length, triage.needsYou.length > 3 ? h('button', { class: 'more', onclick: listOf('talk') }, `See all ${triage.needsYou.length}`) : null),
      h('div', { class: 'stack' }, triage.needsYou.slice(0, 3).map((p) => personCard(p, { as, subject }))),
    ] : null,
  ];
};

// ---------------------------------------------------------------- people ---
// Meera's controls. Students: add (the section is chosen while making the code), move, make inactive,
// transferred (TC given), delete. Teachers: add, replace, make inactive, delete, and approving a
// teacher from another section to cover a subject nobody teaches. There is no "pause".
VIEWS['coordinator.alerts'] = async (ctx) => {
  const list = await api(`/alerts?for=coordinator:${hatId()}`);
  ctx.count = list.count;
  const vacant = list.items.filter((i) => i.kind === 'vacancy').length;
  const behind = list.items.filter((i) => i.kind === 'behind').length;
  return [
    h('section', { class: 'hero' },
      h('h2', null, '🔔 Alerts'),
      h('p', null, list.items.length ? `${plural(list.items.length, 'thing')} need a decision or a look.` : 'Nothing needs you right now. 🎉'),
      h('div', { class: 'chips' }, vacant ? chip(`${vacant} without a teacher`) : null, behind ? chip(`${behind} falling behind`) : null)),
    alertFeed(list.items, goCoordinator, 'Nothing needs you right now. A subject with no teacher, or a class falling behind, will show up here.', { byNew: true }),
  ];
};

/** What ends a cover: its last day if it has one, or sooner if the teacher is back or a new one joins. The same words the teacher was asked in. */
const coverEnds = (g) => {
  const who = [g.absent && `${g.absent} is back`, g.incoming && `${g.incoming} joins`].filter(Boolean).join(' or ') || 'a teacher joins';
  return g.until ? `${calDay(g.until)}, or sooner if ${who}` : who;
};

const peopleUi = { sub: 'students', filter: 'all', q: '', open: null, act: null, notice: null, shown: 15 };
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const shortDay = (day) => new Date(`${String(day).slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
/** "Fri 18 Dec" for a calendar day written YYYY-MM-DD: the date itself, whatever time zone this phone is in. */
const calDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
/** An optional date box: empty means no date. `value()` is the day (YYYY-MM-DD) or undefined. */
function dayBox(label, hint) {
  const input = h('input', { type: 'date', min: todayLocal(), 'aria-label': label });
  return { node: h('div', { class: 'daybox' }, h('label', null, label), input, hint ? h('div', { class: 'muted small' }, hint) : null), value: () => input.value || undefined };
}
const firstName = (name) => String(name).split(' ')[0];
const when = (grant) => `${grant.subject ?? 'All subjects'} · ${grant.className}`;

/**
 * Correcting a spelling: one field that starts as the name now, and a Save. The server decides whether the name can be
 * kept (letters, 80 characters, not a name someone else here has) and says what is wrong in words, which the button shows.
 * `save(name)` is what happens next; it gets the cleaned-up name and returns once the screen has been drawn again.
 */
function renameForm(current, save, note) {
  const field = h('input', { value: current, maxLength: 80, autocomplete: 'off', 'aria-label': 'Name as it should be' });
  return [
    h('label', null, 'Name as it should be'),
    field,
    note ? h('p', { class: 'muted small' }, note) : null,
    h('div', { class: 'actions' }, button('Save name', async () => {
      const name = field.value.replace(/\s+/g, ' ').trim();
      if (!name) throw new Error('Write the name first.');
      if (name === current) throw new Error('This is the name already. Change it, then save.');
      await save(name);
    })),
  ];
}
const RENAME_NOTE = 'It changes everywhere from now on. Messages already waiting to go, and old lines in the history, keep the old spelling.';

/** The account's own list (the role switcher, the Both button) holds names too. Read it again after one is corrected. */
async function refreshMe() {
  try { state.me = await api('/me'); } catch { /* the screen drawn next says so if the sign-in has gone */ }
}

/** A button that asks for a second tap before it does something that cannot be undone. */
function confirmButton(label, armedLabel, run, cls = 'danger') {
  let armed = false;
  const b = h('button', { class: `btn ${cls}`, type: 'button' }, label);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true;
      b.textContent = armedLabel;
      setTimeout(() => { armed = false; b.textContent = label; }, 6000);
      return;
    }
    b.disabled = true;
    try { await run(); } catch (err) { toast(err.message); } finally { b.disabled = false; armed = false; b.textContent = label; }
  });
  return b;
}

/** Section chips with nothing chosen yet: the coordinator always decides, there is no default. */
function sectionChoice(classes, exclude = null) {
  let picked = null;
  const box = h('div', { class: 'seg' });
  const draw = () => box.replaceChildren(...classes.filter((c) => c.classId !== exclude).map((c) =>
    h('button', { type: 'button', class: picked === c.classId ? 'on' : '', onclick: () => { picked = c.classId; draw(); } }, c.name)));
  draw();
  return { node: box, get value() { return picked; } };
}

/** Codes and links to hand over, kept at the top until she taps Done. */
function noticeCard() {
  const n = peopleUi.notice;
  if (!n) return null;
  return h('div', { class: 'card notice' },
    h('div', { class: 'row' }, h('h3', null, n.title), button('Done', () => { peopleUi.notice = null; return show(); }, 'ghost sm')),
    n.lines.map((l) => h('div', { class: 'rosterrow' },
      h('div', { class: 'grow' }, h('div', { style: 'font-weight:700' }, l.label), h('div', { class: 'muted pre small' }, l.code)),
      button('Copy invite link', () => copy(l.link), 'ghost sm'))),
    h('p', { class: 'muted small' }, 'Send each code or link to that person. It works once.'));
}

const peopleTabs = (data) => h('div', { class: 'seg', style: 'margin-bottom:14px' },
  [['students', 'Students'], ['teachers', 'Teachers'], ['settings', 'Settings']].map(([key, label]) =>
    h('button', { type: 'button', class: peopleUi.sub === key ? 'on' : '', onclick: () => { peopleUi.sub = key; peopleUi.open = null; peopleUi.act = null; show(); } }, label)));

VIEWS['coordinator.people'] = async () => {
  const data = await api(`/coordinator/schools/${hatId()}/people`);
  if (peopleUi.sub === 'teachers') return [peopleTabs(data), noticeCard(), ...teachersTab(data)];
  if (peopleUi.sub === 'settings') return [peopleTabs(data), noticeCard(), await settingsTab()];
  return [peopleTabs(data), noticeCard(), ...studentsTab(data)];
};

// -- students --
function studentsTab(data) {
  const { classes, students } = data;
  const states = { inactive: students.filter((s) => s.state === 'inactive').length, transferred: students.filter((s) => s.state === 'transferred').length };
  if ((peopleUi.filter === 'inactive' && !states.inactive) || (peopleUi.filter === 'transferred' && !states.transferred)) peopleUi.filter = 'all';

  const name = h('input', { placeholder: 'Student’s full name', maxLength: 80, autocomplete: 'off' });
  const where = sectionChoice(classes);
  const add = h('div', { class: 'card' }, h('h3', null, 'Add a student'),
    h('label', null, 'Name'), name,
    h('label', null, 'Section: you choose'), where.node,
    h('div', { class: 'actions' }, button('Add and create code', async () => {
      if (!name.value.trim()) throw new Error('Write the student’s name first.');
      if (where.value == null) throw new Error('Choose the section first.');
      const r = await api(`/classes/${where.value}/students`, { method: 'POST', body: { names: [name.value] } });
      const section = classes.find((c) => c.classId === where.value).name;
      if (!r.added.length) throw new Error(`${name.value.trim()} is already in ${section}.`);
      peopleUi.notice = { title: `${r.added[0].name} is in ${section}`, lines: [{ label: r.added[0].name, code: r.added[0].code, link: r.added[0].link }] };
      peopleUi.filter = 'all';
      peopleUi.q = '';
      return show();
    })));

  const list = h('div');
  const search = h('input', { type: 'search', placeholder: 'Find a student', value: peopleUi.q, autocomplete: 'off' });
  const filters = h('div', { class: 'seg', style: 'margin:10px 0 4px' });

  const shown = () => students.filter((s) => {
    if (peopleUi.q && !s.name.toLowerCase().includes(peopleUi.q.toLowerCase())) return false;
    if (peopleUi.filter === 'all') return true;
    if (peopleUi.filter === 'inactive' || peopleUi.filter === 'transferred') return s.state === peopleUi.filter;
    return s.state === 'active' && String(s.classId) === peopleUi.filter;
  });
  const drawList = () => {
    const rows = shown();
    const open = rows.find((s) => s.studentId === peopleUi.open);
    // Only the first screenful is drawn; the one being managed always stays on screen.
    const visible = rows.slice(0, peopleUi.shown);
    if (open && !visible.includes(open)) visible.push(open);
    fill(list, ...(rows.length ? visible.map((s) => studentRow(s)) : [h('p', { class: 'muted' }, 'No one matches.')]),
      rows.length > visible.length ? h('div', { class: 'actions' }, button(`Show more (${rows.length - visible.length} left)`, () => { peopleUi.shown += 20; drawList(); }, 'ghost sm')) : null);
    filters.replaceChildren(...[
      ['all', `All ${students.length}`],
      ...classes.map((c) => [String(c.classId), `${c.name} ${c.students}`]),
      ...(states.inactive ? [['inactive', `Inactive ${states.inactive}`]] : []),
      ...(states.transferred ? [['transferred', `Transferred ${states.transferred}`]] : []),
    ].map(([key, label]) => h('button', { type: 'button', class: peopleUi.filter === key ? 'on' : '', onclick: () => { peopleUi.filter = key; peopleUi.shown = 15; drawList(); } }, label)));
  };
  search.addEventListener('input', () => { peopleUi.q = search.value.trim(); peopleUi.shown = 15; drawList(); });

  function studentRow(s) {
    const isOpen = peopleUi.open === s.studentId;
    const where = s.state === 'transferred'
      ? [s.transfer.className ? `Was in ${s.transfer.className}, left ${shortDay(s.transfer.on)}` : `Left ${shortDay(s.transfer.on)}`, s.transfer.note].filter(Boolean).join(' · ')
      : s.state === 'inactive' ? 'Not in a section' : s.className;
    const status = s.state === 'active' ? (s.linked ? chip('Joined', 'green') : chip('Not joined', 'grey')) : s.state === 'inactive' ? chip('Inactive', 'amber') : chip('Transferred', 'blue');
    return h('div', { class: 'prow' },
      h('div', { class: 'rosterrow' },
        avatar(s.name, 'sm'),
        h('div', { class: 'grow' },
          h('div', { style: 'font-weight:700' }, s.name),
          h('div', { class: 'muted small' }, where),
          h('div', { class: 'quick', style: 'margin-top:4px' }, status, s.state === 'active' && !s.linked && s.code ? h('span', { class: 'muted pre small' }, s.code) : null)),
        h('div', { class: 'btncol' },
          button('Record', () => openStudent({ studentId: s.studentId, name: s.name }), 'ghost sm'),
          button(isOpen ? 'Close' : 'Manage', () => { peopleUi.open = isOpen ? null : s.studentId; peopleUi.act = null; drawList(); }, 'ghost sm'))),
      isOpen ? panel(s) : null);
  }

  function panel(s) {
    const first = firstName(s.name);
    const act = peopleUi.act;
    const choose = (key, label, cls = 'ghost sm') => button(label, () => { peopleUi.act = act === key ? null : key; drawList(); }, `${cls}${act === key ? ' on' : ''}`);
    const done = async (path, body, message) => {
      await api(path, { method: 'POST', body });
      toast(message);
      peopleUi.open = null;
      peopleUi.act = null;
      return show();
    };
    const choices = s.state === 'active' ? [choose('rename', 'Rename'), choose('move', 'Move'), choose('inactive', 'Make inactive'), choose('transfer', 'Transferred'), choose('delete', 'Delete', 'danger sm')]
      : s.state === 'inactive' ? [choose('rename', 'Rename'), choose('activate', 'Make active'), choose('transfer', 'Transferred'), choose('delete', 'Delete', 'danger sm')]
      : [choose('rename', 'Rename'), choose('activate', 'Re-admit'), choose('delete', 'Delete', 'danger sm')];

    let form = null;
    if (act === 'rename') {
      form = renameForm(s.name, async (name) => {
        const r = await api(`/coordinator/students/${s.studentId}/rename`, { method: 'POST', body: { name } });
        peopleUi.open = null;
        peopleUi.act = null;
        toast(`Now ${r.name}`);
        await refreshMe();
        return show();
      }, RENAME_NOTE);
    } else if (act === 'move') {
      const to = sectionChoice(classes, s.classId);
      form = [h('label', null, `Move ${first} to`), to.node, h('p', { class: 'muted small' }, 'What they still owe in the old section is closed. They get the new section’s work.'),
        h('div', { class: 'actions' }, button(`Move ${first}`, async () => {
          if (to.value == null) throw new Error('Choose the section first.');
          return done(`/coordinator/students/${s.studentId}/move`, { classId: to.value }, `${first} moved`);
        }))];
    } else if (act === 'inactive') {
      form = [h('p', { class: 'muted' }, `${first} will not owe any work or get any messages. Nothing is deleted, and you can make them active again.`),
        h('div', { class: 'actions' }, button('Make inactive', () => done(`/coordinator/students/${s.studentId}/inactivate`, {}, `${first} is inactive`)))];
    } else if (act === 'activate') {
      const to = sectionChoice(classes);
      form = [h('label', null, `Put ${first} in`), to.node,
        h('div', { class: 'actions' }, button(s.state === 'transferred' ? 'Re-admit' : 'Make active', async () => {
          if (to.value == null) throw new Error('Choose the section first.');
          const r = await api(`/coordinator/students/${s.studentId}/activate`, { method: 'POST', body: { classId: to.value } });
          peopleUi.open = null;
          peopleUi.act = null;
          if (r.code) peopleUi.notice = { title: `${s.name} is back`, lines: [{ label: s.name, code: r.code, link: r.link }] };
          toast(`${first} is active`);
          return show();
        }))];
    } else if (act === 'transfer') {
      const on = h('input', { type: 'date', value: todayLocal() });
      const note = h('input', { placeholder: 'TC number or a note (optional)', maxLength: 120 });
      form = [h('label', null, 'Date of transfer'), on, h('label', null, 'TC number or note'), note,
        h('p', { class: 'muted small' }, `${first} stops owing work and getting messages, and their invite code stops working. The record stays.`),
        h('div', { class: 'actions' }, button('Mark transferred', () => done(`/coordinator/students/${s.studentId}/transfer`, { on: on.value || undefined, note: note.value }, `${first} is marked transferred`)))];
    } else if (act === 'delete') {
      form = [h('p', { class: 'warn' }, `This erases ${s.name} and all their work, answers and messages for good. It cannot be undone. If they left the school, use Transferred instead.`),
        h('div', { class: 'actions' }, confirmButton('Delete', 'Tap again to delete for good', () => done(`/coordinator/students/${s.studentId}/delete`, { confirm: true }, `${first} was deleted`)))];
    }
    return h('div', { class: 'panel' }, h('div', { class: 'actions', style: 'margin-top:0' }, choices), form);
  }

  drawList();
  return [add, h('div', { class: 'card', style: 'margin-top:14px' }, search, filters, list)];
}

// A teacher's codes made together (one per section) open with any of them, so the screen shows one link for each person and subject.
function oneLink(invites) {
  const groups = new Map();
  for (const i of invites) {
    const key = `${i.name ?? ''}|${(i.subject ?? '').toLowerCase()}`;
    const g = groups.get(key) ?? { ...i, className: '', codes: [] };
    g.codes.push(i.code);
    g.className = [g.className, i.className].filter(Boolean).sort().join(' and ');
    groups.set(key, g);
  }
  return [...groups.values()];
}

// -- teachers --
function teachersTab(data) {
  const { classes } = data;
  const sections = (t) => t.grants.map((g) => chip(`${when(g)}${g.cover ? ' · covering' : ''}`, g.cover ? 'amber' : 'blue'));
  const handOver = (title, invites) => {
    peopleUi.notice = { title, lines: oneLink(invites).map((i) => ({ label: `${i.subject ?? ''} ${i.className}`.trim(), code: i.code, link: i.link })) };
    peopleUi.open = null;
    peopleUi.act = null;
    return show();
  };

  const gapCards = data.gaps.length ? [
    sectionTitle('⚠️ Needs a teacher', data.gaps.length),
    h('div', { class: 'cards' }, data.gaps.map((g) => { const last = dayBox('Last day of the cover (optional)', 'Leave it empty to cover until a teacher is back or joins.'); return h('div', { class: 'card' },
      h('h3', null, `${g.subject} in ${g.className} has no teacher`),
      h('div', { class: 'muted' }, `${g.away ? `${g.away} is away. ` : ''}${plural(g.tasks, 'task')} open${g.waiting ? `, ${plural(g.waiting, 'alert')} waiting` : ''}. Ask a ${g.subject} teacher from another section to take it over. They have to accept first: until they do, nothing moves and alerts keep waiting.`),
      g.request
        ? h('div', { class: 'actions' },
          chip(`Waiting for ${g.request.teacherName} to accept${g.request.until ? ` · until ${calDay(g.request.until)}` : ''}`, 'amber'),
          button('Take back', async () => { await api(`/coordinator/covers/requests/${g.request.id}/withdraw`, { method: 'POST' }); toast('Request taken back'); return show(); }, 'ghost sm'))
        : [
          g.declined ? h('p', { class: 'muted small' }, `${g.declined.teacherName} said they cannot take it.`) : null,
          g.candidates.length
            ? [last.node, h('div', { class: 'actions' }, g.candidates.map((c) => confirmButton(`Ask ${c.name} (${g.subject} ${c.className})`, `Tap again: ask ${firstName(c.name)} to cover ${g.className}`, async () => {
              await api(`/coordinator/schools/${hatId()}/covers`, { method: 'POST', body: { classId: g.classId, subject: g.subject, teacherId: c.staffId, until: last.value() } });
              toast(`Asked ${firstName(c.name)}. Nothing moves until they accept.`);
              return show();
            }, 'good')))]
            : h('p', { class: 'muted small' }, `No other section has a ${g.subject} teacher. Add one below.`)]); })),
  ] : [];

  const card = (t) => {
    const key = `t${t.id}`;
    const isOpen = peopleUi.open === key;
    const act = peopleUi.act;
    const first = firstName(t.name);
    const choose = (k, label, cls = 'ghost sm') => button(label, () => { peopleUi.act = act === k ? null : k; show(); }, `${cls}${act === k ? ' on' : ''}`);
    const own = t.grants.filter((g) => !g.cover);
    const covers = t.grants.filter((g) => g.cover);
    let form = null;
    if (act === 'rename') {
      form = renameForm(t.name, async (name) => {
        const r = await api(`/coordinator/teachers/${t.id}/rename`, { method: 'POST', body: { name } });
        peopleUi.open = null;
        peopleUi.act = null;
        toast(`Now ${r.name}`);
        await refreshMe();
        return show();
      }, `All of ${first}’s sections change together. ${RENAME_NOTE}`);
    } else if (act === 'replace') {
      const name = h('input', { placeholder: 'New teacher’s full name', maxLength: 80 });
      form = [h('label', null, `Who takes over from ${first}?`), name,
        h('p', { class: 'muted small' }, `${first} loses access now. The new teacher joins with a code for each section and takes over the tasks. Until then, what students ask waits.`),
        h('div', { class: 'actions' }, confirmButton('Replace', `Tap again to replace ${first}`, async () => {
          if (!name.value.trim()) throw new Error('Write the new teacher’s name first.');
          const r = await api(`/coordinator/teachers/${t.id}/replace`, { method: 'POST', body: { name: name.value, confirm: true } });
          toast(`${first} replaced`);
          return handOver(`${name.value.trim()} takes over from ${first}`, r.invites);
        }, 'danger'))];
    } else if (act === 'inactive') {
      const back = dayBox('Expected back on (optional)', 'You get a reminder that day. They stay inactive until you make them active; nothing changes by itself.');
      form = [h('p', { class: 'muted' }, `${first} stops getting alerts and cannot open their classes. Their tasks and history stay, and you can make them active again.`),
        back.node,
        h('div', { class: 'actions' }, button('Make inactive', async () => { await api(`/coordinator/teachers/${t.id}/inactivate`, { method: 'POST', body: { backOn: back.value() } }); toast(`${first} is inactive`); peopleUi.open = null; peopleUi.act = null; return show(); }))];
    } else if (act === 'delete') {
      form = [h('p', { class: 'warn' }, `${t.name} is removed from the school. What they set for students stays and goes to whoever teaches the subject next.`),
        h('div', { class: 'actions' }, confirmButton('Delete', 'Tap again to delete', async () => { await api(`/coordinator/teachers/${t.id}/delete`, { method: 'POST', body: { confirm: true } }); toast(`${first} was deleted`); peopleUi.open = null; peopleUi.act = null; return show(); }))];
    }
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'person' }, avatar(t.name), h('div', null, h('div', { class: 'who' }, t.name), h('div', { class: 'muted small' }, [...new Set(t.grants.map((g) => g.subject).filter(Boolean))].join(', ') || 'Teacher'))),
        button(isOpen ? 'Close' : 'Manage', () => { peopleUi.open = isOpen ? null : key; peopleUi.act = null; show(); }, 'ghost sm')),
      h('div', { class: 'quick' }, sections(t)),
      covers.map((g) => h('div', { class: 'row', style: 'margin-top:10px' }, h('div', { class: 'muted small' }, `Covering ${g.subject} in ${g.className} until ${coverEnds(g)}`),
        confirmButton('End cover', 'Tap again to end', async () => { await api('/coordinator/covers/end', { method: 'POST', body: { teacherId: g.staffId } }); toast('Cover ended'); return show(); }, 'ghost sm'))),
      isOpen ? h('div', { class: 'panel' }, h('div', { class: 'actions', style: 'margin-top:0' },
        choose('rename', 'Rename'),
        own.length ? [choose('replace', 'Replace'), choose('inactive', 'Make inactive'), choose('delete', 'Delete', 'danger sm')] : h('span', { class: 'muted small' }, 'Only covers another section.')), form) : null);
  };

  const inactiveCard = (t) => {
    const key = `i${t.key}`;
    const isOpen = peopleUi.open === key;
    const act = isOpen ? peopleUi.act : null;
    const first = firstName(t.name);
    const choose = (k, label, cls = 'ghost sm') => button(label, () => { peopleUi.open = key; peopleUi.act = act === k ? null : k; show(); }, `${cls}${act === k ? ' on' : ''}`);
    let form = null;
    if (act === 'rename') {
      form = renameForm(t.name, async (name) => {
        const r = await api(`/coordinator/inactive-teachers/${t.key}/rename`, { method: 'POST', body: { name } });
        peopleUi.open = null;
        peopleUi.act = null;
        toast(`Now ${r.name}`);
        await refreshMe();
        return show();
      }, `All of ${first}’s sections change together. ${RENAME_NOTE}`);
    } else if (act === 'replace') {
      const name = h('input', { placeholder: 'New teacher’s full name', maxLength: 80 });
      form = [h('label', null, `Who takes over from ${first}?`), name,
        h('div', { class: 'actions' }, confirmButton('Replace', `Tap again to replace ${first}`, async () => {
          if (!name.value.trim()) throw new Error('Write the new teacher’s name first.');
          const r = await api(`/coordinator/inactive-teachers/${t.key}/replace`, { method: 'POST', body: { name: name.value, confirm: true } });
          return handOver(`${name.value.trim()} takes over from ${first}`, r.invites);
        }, 'danger'))];
    } else if (act === 'delete') {
      form = [h('p', { class: 'warn' }, `${t.name} is removed from the school for good. What they set for students stays.`),
        h('div', { class: 'actions' }, confirmButton('Delete', 'Tap again to delete', async () => { await api(`/coordinator/inactive-teachers/${t.key}/delete`, { method: 'POST', body: { confirm: true } }); toast(`${first} was deleted`); peopleUi.open = null; peopleUi.act = null; return show(); }))];
    }
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'person' }, avatar(t.name), h('div', null, h('div', { class: 'who' }, t.name), h('div', { class: 'muted small' }, `Inactive since ${shortDay(t.since)}${t.backOn ? ` · expected back ${calDay(t.backOn)}` : ''}`))), chip('Inactive', 'amber')),
      h('div', { class: 'quick' }, t.grants.map((g) => chip(when(g), 'grey'))),
      h('div', { class: 'actions' },
        button('Make active', async () => { await api(`/coordinator/inactive-teachers/${t.key}/activate`, { method: 'POST', body: {} }); toast(`${first} is active`); return show(); }, 'good sm'),
        choose('rename', 'Rename'), choose('replace', 'Replace'), choose('delete', 'Delete', 'danger sm')),
      form ? h('div', { class: 'panel' }, form) : null);
  };

  // A teacher who has not joined yet: the codes waiting for them. Correcting the name changes every code of theirs.
  const invitedRow = (i) => {
    const key = `v${i.code}`;
    const renaming = peopleUi.open === key && peopleUi.act === 'rename';
    return h('div', { class: 'prow', style: 'padding:10px 0' },
      h('div', { style: 'font-weight:700' }, i.name),
      h('div', { class: 'muted small' }, [i.subject, i.className, i.code].filter(Boolean).join(' · ')),
      h('div', { class: 'quick' }, button('Copy invite link', () => copy(i.link), 'ghost sm'),
        button('Rename', () => { peopleUi.open = renaming ? null : key; peopleUi.act = renaming ? null : 'rename'; show(); }, `ghost sm${renaming ? ' on' : ''}`),
        confirmButton('Cancel', 'Tap again to cancel', async () => { for (const code of i.codes) await api(`/coordinator/invites/${code}/revoke`, { method: 'POST', body: {} }); toast('Invite cancelled'); return show(); }, 'ghost sm')),
      renaming ? h('div', { class: 'panel' }, renameForm(i.name, async (name) => {
        const r = await api(`/coordinator/invites/${i.code}/rename`, { method: 'POST', body: { name } });
        peopleUi.open = null;
        peopleUi.act = null;
        toast(`Now ${r.name}`);
        await refreshMe();
        return show();
      }, `Every code waiting for ${firstName(i.name)} changes with it. Whoever has the link sees the new name when they join.`)) : null);
  };

  // A new teacher: one link for all the sections chosen, redeemed in the bot like any other invite.
  const name = h('input', { placeholder: 'Teacher’s full name', maxLength: 80 });
  const subject = h('input', { placeholder: 'Subject, e.g. Maths', maxLength: 40 });
  const picked = new Set();
  const boxes = classes.map((c) => h('label', null, h('input', { type: 'checkbox', onchange: (e) => { if (e.target.checked) picked.add(c.classId); else picked.delete(c.classId); } }), ` ${c.name}`));
  const addCard = h('div', { class: 'card' }, h('h3', null, 'Add a teacher'),
    h('label', null, 'Name'), name, h('label', null, 'Subject'), subject,
    h('label', null, 'Sections'), h('div', { class: 'checks' }, boxes),
    h('div', { class: 'actions' }, button('Create invite', async () => {
      if (!name.value.trim() || !subject.value.trim()) throw new Error('Write the name and the subject.');
      if (!picked.size) throw new Error('Choose at least one section.');
      const r = await api(`/coordinator/schools/${hatId()}/teachers`, { method: 'POST', body: { name: name.value, subject: subject.value, classIds: [...picked] } });
      return handOver(`${name.value.trim()} · ${subject.value.trim()}`, r.invites);
    })));

  return [
    ...gapCards,
    sectionTitle('Teachers', data.teachers.length || null),
    data.teachers.length ? h('div', { class: 'cards' }, data.teachers.map(card)) : h('div', { class: 'card' }, emptyState('🧑‍🏫', 'No teacher has joined yet.')),
    data.inactiveTeachers.length ? [sectionTitle('Inactive teachers', data.inactiveTeachers.length), h('div', { class: 'cards' }, data.inactiveTeachers.map(inactiveCard))] : null,
    data.teacherInvites.length ? [sectionTitle('🔑 Invites not used yet', oneLink(data.teacherInvites).length), h('div', { class: 'card' }, oneLink(data.teacherInvites).map(invitedRow))] : null,
    h('div', { style: 'margin-top:14px' }, addCard),
  ];
}

// -- settings --
async function settingsTab() {
  const data = await api(`/coordinator/schools/${hatId()}`);
  const start = h('input', { type: 'time', value: data.school.quietStart });
  const end = h('input', { type: 'time', value: data.school.quietEnd });
  return h('div', null,
    sectionTitle('🌙 Quiet hours'),
    h('div', { class: 'card' }, h('div', { class: 'muted' }, 'No bot-initiated messages in this window. Same start and end turns it off.'),
      h('label', null, 'From'), start, h('label', null, 'Until'), end,
      h('div', { class: 'actions' }, button('Save', async () => {
        await api(`/coordinator/schools/${hatId()}/settings`, { method: 'POST', body: { quietStart: start.value, quietEnd: end.value } });
        toast('Saved');
      }))),
    sectionTitle('👤 Your name'),
    h('div', { class: 'card' }, h('div', { class: 'muted' }, 'A teacher sees this when you ask them to cover a subject. Only you can change it.'),
      renameForm(data.you.name, async (name) => {
        const r = await api(`/coordinator/schools/${hatId()}/my-name`, { method: 'POST', body: { name } });
        toast(`Now ${r.name}`);
        await refreshMe();
        return show();
      }, 'A question already sent to a teacher keeps the old spelling.')));
}

VIEWS['coordinator.health'] = async () => {
  const { health } = await api(`/coordinator/schools/${hatId()}`);
  return [
    h('div', { class: 'tiles' },
      tile(health.pendingMessages, 'messages waiting', '📨', 'blue', false),
      tile(health.failedMessages, 'failed (7 days)', '⚠️', 'red', health.failedMessages > 0),
      tile(health.modelFailures24h, 'AI failures (24 h)', '🤖', 'amber', health.modelFailures24h > 0)),
    h('p', { class: 'muted center', style: 'margin-top:12px' }, `Background job last ran: ${health.lastJobRun ?? 'not yet'}`),
    state.me.demo ? languageCheckCard() : null,
  ];
};

/** Scores the live model on sample messages with known answers (evals/cases.json). */
function languageCheckCard() {
  const out = h('div', { class: 'pre muted' });
  return h('div', { class: 'card' },
    h('div', { class: 'muted' }, 'How well does the live AI read sample messages? Uses a part of the daily AI allowance.'),
    h('div', { class: 'actions' }, button('Check language understanding', async () => {
      const failed = [];
      let done = 0;
      let passed = 0;
      for (;;) {
        const r = await api(`/coordinator/schools/${hatId()}/language-check`, { method: 'POST', body: { from: done } });
        // A whole group the AI did not answer means it is not answering at all, most often because its free daily allowance is
        // used up. Going on would repeat that for the rest of the set (and log every one), so stop and say so.
        if (r.results.length && r.results.every((x) => x.unavailable)) {
          out.textContent = [
            done ? `${passed} of ${done} passed before the AI stopped answering.` : null,
            'The AI is not answering, so the check has stopped. Most often its free daily allowance is used up. Nothing is broken: teachers get the form and students get buttons until it is back. Try again later.',
            ...failed,
          ].filter(Boolean).join('\n');
          return;
        }
        done += r.results.length;
        for (const x of r.results) { if (x.wrong.length) failed.push(`✘ ${x.id}: ${x.wrong.join('; ')}`); else passed++; }
        const running = r.results.length && done < r.total;
        out.textContent = [`${passed} of ${done} passed${running ? ` (still running, ${r.total} in all)` : ''}`, ...failed].join('\n');
        if (!running) return;
      }
    }, 'ghost')),
    out);
}

// ----------------------------------------------------------------- start ---
/** A dashboard link from Telegram carries a one-time code after the "#". Trade it for a cookie, and take it out of the address bar. */
async function signInFromLink() {
  const link = new URLSearchParams(location.hash.slice(1)).get('link');
  if (!link) return;
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  await api('/session', { method: 'POST', body: { link } });
}

/** On a phone that holds several teachers, a link to a task opens as the teacher the task belongs to. */
async function chooseOwner(assignmentId) {
  const res = await fetch(`/api/teacher/assignments/${assignmentId}`, { headers: { ...authHeaders(), 'x-teacher': '*' } }).catch(() => null);
  if (!res?.ok) return;
  const { assignment: a } = await res.json();
  const takes = (t) => t.classes.some((c) => c.classId === a.classId);
  const owner = state.me.teachers.find((t) => takes(t) && (t.subjects ?? '').split(', ').includes(a.subject ?? '')) ?? state.me.teachers.find(takes);
  if (owner) {
    state.hat = `teacher:${owner.name}`;
    state.tab = TABS.teacher[0][0];
  }
}

// ------------------------------------------------ a request to cover a subject: answered before anything else ---
let gateOpen = false;

/** The questions waiting for this person, one pop-up at a time. It has no close button: it is answered, or it stays. */
async function checkCoverRequests() {
  if (gateOpen || !state.me?.teachers?.length) return;
  let requests = [];
  try { ({ requests } = await api('/covers/pending')); } catch { return; }
  if (!requests.length) return;
  gateOpen = true;
  try { await askCover(requests[0], state.me.teachers.length > 1); } finally { gateOpen = false; }
  return checkCoverRequests();
}

function askCover(r, severalTeachers) {
  return new Promise((resolve) => {
    const who = [r.absent && `${r.absent} is back`, r.incoming && `${r.incoming} joins`].filter(Boolean).join(' or ') || 'a teacher joins';
    const until = r.until ? `${calDay(r.until)}, or sooner if ${who}` : who;
    const buttons = h('div', { class: 'actions' });
    const answer = async (accept) => {
      for (const b of buttons.querySelectorAll('button')) b.disabled = true;
      try {
        const out = await api(`/covers/requests/${r.id}/${accept ? 'accept' : 'decline'}`, { method: 'POST' });
        if (out.result === 'closed') toast('That request was already answered.');
        else if (out.result === 'not_needed') toast(`${r.subject} in ${r.className} has a teacher now.`);
        else toast(accept ? `You now teach ${r.subject} for ${r.className}. Its students have been told.` : 'Told the coordinator. Nothing has changed.');
        // A new section can change what the app offers this person: reload who they are first.
        if (accept) state.me = await api('/me');
        gate.remove();
        document.querySelector('.app')?.removeAttribute('inert');
        resolve();
        await show();
      } catch (err) {
        for (const b of buttons.querySelectorAll('button')) b.disabled = false;
        toast(err.message);
      }
    };
    buttons.append(button('Accept and take over', () => answer(true), 'good'), button("I can't take this", () => answer(false), 'ghost'));
    const gate = h('div', { class: 'gate', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'gate-title', 'aria-describedby': 'gate-text' },
      h('div', { class: 'gate-card' },
        h('div', { class: 'gate-icon', 'aria-hidden': 'true' }, '🙋'),
        h('div', { class: 'gate-tag' }, 'Your answer is needed'),
        h('h2', { id: 'gate-title' }, `Take over ${r.subject} for ${r.className}?`),
        h('p', { id: 'gate-text' }, `${r.by ?? 'The coordinator'} has asked ${severalTeachers ? r.teacherName : 'you'} to cover ${r.subject} for ${r.className}${r.absent ? ` while ${r.absent} is away` : ''}, until ${until}.`),
        h('div', { class: 'gate-chips' }, chip(plural(r.tasks, 'open task'), 'blue'), chip(plural(r.students, 'student'), 'blue'), r.waiting ? chip(`${plural(r.waiting, 'alert')} waiting`, 'amber') : null),
        h('p', { class: 'muted' }, 'Nothing is yours until you accept. When you do, the tasks, alerts and students of this section appear in your dashboard, and its students are told you are their teacher for now.'),
        buttons));
    document.body.append(gate);
    document.querySelector('.app')?.setAttribute('inert', '');
    gate.querySelector('button')?.focus();
  });
}

async function start() {
  try {
    if (!inTelegram) await signInFromLink();
    state.me = await api('/me');
  } catch (err) {
    $('view').replaceChildren(err.status === 401 ? signInCard(err.message) : h('div', null, emptyState('⚠️', err.message), h('div', { class: 'center' }, button('Retry', start))));
    return;
  }
  const list = hats(state.me);
  if (!list.length) {
    $('view').replaceChildren(emptyState('🔗', 'You are not linked to a school yet. Send your invite code to the bot first.'));
    return;
  }
  // Start on whoever the chat is set to (/switch), else the first choice.
  const acting = state.me.actingAs?.startsWith('student:') ? state.me.actingAs
    : state.me.actingAs?.startsWith('teacher:') ? state.me.actingAs : null;
  state.hat = list.find((x) => x.key === acting)?.key ?? list[0].key;
  state.tab = TABS[role()][0][0];

  const assignment = Number(params.get('assignment'));
  if (role() === 'teacher' && assignment) {
    if (state.me.teachers.length > 1) await chooseOwner(assignment);
    state.detail = { type: 'assignment', id: assignment };
  }
  else if (role() === 'teacher' && params.get('new')) state.detail = { type: 'form' };
  else if (role() === 'coordinator' && params.get('people')) { state.tab = 'people'; peopleUi.sub = 'teachers'; }
  await show();
  checkCoverRequests();
  // The number on the tab follows the world: every minute, and when the app comes back to the front.
  setInterval(() => { if (state.me && !document.hidden) { refreshAlertCount(); checkCoverRequests(); } }, 60_000);
  document.addEventListener('visibilitychange', () => { if (state.me && !document.hidden) { refreshAlertCount(); checkCoverRequests(); } });
}
start();
