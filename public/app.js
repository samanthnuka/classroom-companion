// Classroom Companion Mini App. Plain JavaScript, no build step.
// All user-supplied text goes into the page with textContent (never innerHTML).

const tg = window.Telegram?.WebApp;
tg?.ready?.();
tg?.expand?.();

const params = new URLSearchParams(location.search);
const state = { me: null, hat: null, tab: null, detail: null };

// ---------------------------------------------------------------- helpers ---
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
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
const uid = () => crypto.randomUUID();
const chip = (label, colour = 'grey') => h('span', { class: `chip c-${colour}` }, label);
const empty = (msg) => h('p', { class: 'muted center' }, msg);

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

/** Sign-in, and which teacher is on screen ("*" is all of them). The server only ever narrows by it. */
const authHeaders = () => ({
  authorization: `tma ${tg?.initData ?? ''}`,
  ...(state.hat ? { 'x-teacher': encodeURIComponent(state.hat.startsWith('teacher:') ? state.hat.slice(8) : '*') } : {}),
});

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...authHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Request failed');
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

async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('Copied'); }
  catch { toast(value); }
}

const STATUS_COLOUR = { assigned: 'grey', acknowledged: 'blue', in_progress: 'blue', blocked: 'red', submitted: 'amber', needs_revision: 'amber', completed: 'green', cancelled: 'grey', excused: 'grey' };
const REASON_COLOUR = { stuck: 'red', stuck_answered: 'blue', question: 'amber', not_received: 'amber', not_linked: 'grey', unreachable: 'grey', overdue: 'red', overdue_silent: 'red', overdue_unseen: 'red', overdue_stuck: 'red', not_seen: 'amber', seen_silent: 'amber', cant_upload: 'blue', redo: 'blue' };
const EVENT_LABEL = {
  assignment_created: 'Task drafted', assignment_published: 'Task sent', assignment_updated: 'Task changed', assignment_cancelled: 'Task cancelled',
  work_acknowledged: 'Saw it', work_in_progress: 'Working', work_blocked: 'Stuck', work_submitted: 'Submitted', work_needs_revision: 'Redo requested',
  work_completed: 'Completed', submission_received: 'Submission received', feedback_sent: 'Feedback sent', feedback_delivered: 'Feedback delivered',
  reminder_sent: 'Reminder sent', flag_question: 'Question', flag_cant_upload: 'Cannot upload', flag_not_received: 'Asked to resend',
  teacher_replied: 'Teacher replied', student_linked: 'Joined', teacher_linked: 'Teacher joined', send_failed: 'Message failed', student_moved: 'Moved class',
  students_added: 'Students added', student_reinvited: 'New invite code', teacher_invited: 'Teacher invited', class_created: 'Class created',
  invite_declined: 'Invite refused (“not me”)',
};
function eventDetail(e) {
  if (e.type === 'students_added') return `${e.detail} student${e.detail === '1' ? '' : 's'}`;
  return e.title ?? (e.detail === e.student ? null : e.detail);
}

// ----------------------------------------------------------------- shell ---
/** "Farah Khan (English · 8A + 8B)" */
const teacherLabel = (t) => `${t.name} (${[t.subjects, t.classes.map((c) => c.className).join(' + ')].filter(Boolean).join(' · ')})`;

function hats(me) {
  const teachers = me.teachers ?? [];
  return [
    // An account that holds several teachers lists each one, and "all of them" for the whole picture.
    ...(teachers.length > 1
      ? [{ key: 'teacher:*', label: 'Teacher: all of them' }, ...teachers.map((t) => ({ key: `teacher:${t.name}`, label: `Teacher: ${teacherLabel(t)}` }))]
      : teachers.length ? [{ key: 'teacher:*', label: 'Teacher' }] : []),
    ...me.coordinator.map((c) => ({ key: `coordinator:${c.schoolId}`, label: `Coordinator · ${c.schoolName}` })),
    ...me.students.map((s) => ({ key: `student:${s.studentId}`, label: `${s.name} (student)` })),
  ];
}

const TABS = {
  teacher: [['today', 'Today'], ['tasks', 'Tasks'], ['class', 'Class'], ['activity', 'Activity']],
  student: [['todo', 'To do'], ['done', 'Done & feedback']],
  coordinator: [['classes', 'Classes'], ['people', 'Invites & settings'], ['health', 'Health']],
};
const role = () => state.hat.split(':')[0];
const hatId = () => Number(state.hat.split(':')[1]);

/** The teacher on screen, or null for all of them. */
const shownTeacher = () => (role() === 'teacher' && state.hat !== 'teacher:*' ? state.me.teachers.find((t) => t.name === state.hat.slice(8)) ?? null : null);
/** Their classes: one teacher's, or every class on the account. */
const myClasses = () => shownTeacher()?.classes ?? state.me.teacher;
/** One phone holding several teachers: a task needs one of them chosen, because the subject is theirs. */
const needsTeacher = () => role() === 'teacher' && state.hat === 'teacher:*' && (state.me.teachers?.length ?? 0) > 1;

function chrome() {
  const me = state.me;
  const list = hats(me);
  const subtitle = {
    teacher: shownTeacher() ? `${shownTeacher().name} · ${[shownTeacher().subjects, shownTeacher().classes.map((c) => c.className).join(' + ')].filter(Boolean).join(' · ')}`
      : me.teacher.map((t) => `${t.className}${t.subject ? ` ${t.subject}` : ''}`).join(' · '),
    student: me.students.find((s) => s.studentId === hatId())?.className ?? '',
    coordinator: 'School overview',
  }[role()];
  const option = (x) => h('option', { value: x.key, selected: x.key === state.hat }, x.label);
  const group = (label, kind) => { const own = list.filter((x) => x.key.startsWith(kind)); return own.length ? h('optgroup', { label }, own.map(option)) : null; };
  const switcher = h('select', { 'aria-label': 'Role', onchange: (e) => { state.hat = e.target.value; state.tab = TABS[role()][0][0]; state.detail = null; show(); } },
    group('Teachers', 'teacher:'), group('Coordinator', 'coordinator:'), group('Students', 'student:'));
  // h() skips null children; replaceChildren() would print the word "null".
  $('header').replaceChildren(h('div', null, h('h1', null, 'Classroom Companion'), h('div', { class: 'sub' }, subtitle)), ...(list.length > 1 ? [switcher] : []));
  $('tabs').replaceChildren(...TABS[role()].map(([key, label]) =>
    h('button', { class: key === state.tab && !state.detail ? 'on' : '', onclick: () => { state.tab = key; state.detail = null; show(); } }, label)));
}

let renderSeq = 0;
async function show() {
  chrome();
  const seq = ++renderSeq;
  document.querySelector('.fab')?.remove();
  if (state.detail) { tg?.BackButton?.show?.(); } else { tg?.BackButton?.hide?.(); }
  try {
    const nodes = state.detail ? await DETAIL[state.detail.type](state.detail) : await VIEWS[`${role()}.${state.tab}`]();
    if (seq === renderSeq) $('view').replaceChildren(...[nodes].flat(Infinity).filter(Boolean));
  } catch (err) {
    if (seq === renderSeq) $('view').replaceChildren(empty(err.message), h('div', { class: 'center' }, button('Retry', show)));
  }
}
const open = (detail) => { state.detail = detail; window.scrollTo(0, 0); return show(); };
tg?.BackButton?.onClick?.(() => { state.detail = null; show(); });
const backLink = () => (tg?.BackButton ? null : button('← Back', () => { state.detail = null; return show(); }, 'ghost'));

function fab() {
  if (needsTeacher()) return;
  const b = button('+ New task', () => open({ type: 'form' }), 'fab');
  document.body.append(b);
}

// --------------------------------------------------------------- teacher ---
const VIEWS = {};
const DETAIL = {};

function demoCard() {
  if (!state.me.demo) return null;
  const select = h('select', null, [[0, 'Now'], [5, '+5 hours'], [20, '+20 hours'], [30, '+30 hours'], [72, '+3 days']].map(([v, l]) => h('option', { value: v }, l)));
  const out = h('div', { class: 'pre muted' });
  return h('div', { class: 'card' },
    h('div', { class: 'muted' }, 'Demo: run the reminder job as if the time were'),
    h('div', { class: 'row', style: 'margin-top:6px' }, select, button('Run', async () => {
      const r = await api('/demo/remind', { method: 'POST', body: { hours: Number(select.value) } });
      out.textContent = `As of ${r.asOf}\n${r.summary}`;
    }, 'ghost')),
    out);
}

VIEWS['teacher.today'] = async () => {
  // A teacher of two sections sees one at a time.
  const classes = myClasses();
  if (classes.length > 1 && !classes.some((c) => c.classId === state.todayClass)) state.todayClass = classes[0].classId;
  const t = await api(classes.length > 1 ? `/teacher/today?class=${state.todayClass}` : '/teacher/today');
  fab();
  const person = (p) => h('div', { class: 'card' },
    h('div', { class: 'row' }, h('h3', null, p.name), chip(p.className)),
    p.items.map((i) => h('div', { class: 'item' },
      h('div', { class: 'row' }, h('div', null, chip(i.label, REASON_COLOUR[i.code]), h('div', { class: 'muted' }, `${i.title} · due ${i.due}`))),
      h('div', { class: 'actions' },
        button('Open', () => open({ type: 'assignment', id: i.assignmentId, focus: i.workId }), 'ghost'),
        ['not_linked', 'unreachable'].includes(i.code) ? button('Get invite link', () => { state.tab = 'class'; return show(); }, 'ghost') : null,
        ['not_seen', 'seen_silent', 'overdue', 'overdue_silent', 'overdue_unseen', 'overdue_stuck', 'stuck', 'stuck_answered', 'redo'].includes(i.code)
          ? button('Nudge', async () => toast((await api(`/teacher/work/${i.workId}/nudge`, { method: 'POST' })).message), 'ghost') : null,
        i.code === 'cant_upload' ? button('Received in class', async () => { await api(`/teacher/work/${i.workId}/received`, { method: 'POST' }); toast('Marked'); return show(); }) : null,
      ))));
  const { handedIn, stuck, asked } = t.recent;
  const recent = [handedIn && `${handedIn} handed in`, stuck && `${stuck} got stuck`, asked && `${asked} asked a question`].filter(Boolean);
  return [
    classes.length > 1 ? h('div', { class: 'actions' }, classes.map((c) =>
      button(c.className, () => { state.todayClass = c.classId; return show(); }, c.classId === state.todayClass ? '' : 'ghost'))) : null,
    h('div', { class: 'stats' },
      [[t.needsYou.length, 'to talk to'], [t.toReview.length, 'to review'], [t.onTrack, 'on track']]
        .map(([n, l]) => h('div', { class: 'stat card' }, h('b', null, n), h('span', null, l)))),
    needsTeacher() ? h('p', { class: 'muted' }, 'This phone holds several teachers. To add a task, choose one at the top.') : null,
    t.total ? h('p', { class: 'muted' }, `Last 24 h: ${recent.join(' · ') || 'nothing new from students'}`) : null,
    t.noReply.length ? h('p', { class: 'muted' }, `No reply yet, nothing due soon: ${t.noReply.join(', ')}`) : null,
    t.notJoined.length ? h('details', { class: 'muted' }, h('summary', null, `${t.notJoined.length} not joined yet`), h('p', null, t.notJoined.join(', '))) : null,
    h('h2', null, 'Talk to, most urgent first'),
    t.needsYou.length ? t.needsYou.map(person) : empty(!t.total ? 'No active tasks yet. Tap “+ New task”.' : t.notJoined.length ? 'Nobody who has joined needs chasing right now.' : 'Nobody needs chasing right now 🎉'),
    t.toReview.length ? [h('h2', null, 'Waiting for your review'), t.toReview.map((r) =>
      h('div', { class: 'card tap', onclick: () => open({ type: 'assignment', id: r.assignmentId, focus: r.workId }) },
        h('div', { class: 'row' }, h('h3', null, r.name), chip('Review', 'amber')),
        h('div', { class: 'muted' }, `${r.className} · ${r.title}`)))] : null,
    demoCard(),
  ];
};

VIEWS['teacher.tasks'] = async () => {
  const { assignments } = await api('/teacher/assignments');
  fab();
  if (!assignments.length) return empty('No tasks yet. Tap “+ New task”, or just type one to the bot.');
  return assignments.map((a) => {
    const parts = [[a.completed, 'green', 'done'], [a.submitted, 'amber', 'to review'], [a.active, 'blue', 'working'], [a.replied, 'blue', 'replied'], [a.blocked, 'red', 'stuck'], [a.silent, 'grey', 'no reply']];
    return h('div', { class: 'card tap', onclick: () => open({ type: 'assignment', id: a.id }) },
      h('div', { class: 'row' }, h('h3', null, a.title), a.status === 'draft' ? chip('Draft', 'amber') : chip(a.class_name)),
      h('div', { class: 'muted' }, `${a.subject ?? ''} · due ${a.due}${a.past ? ' (past)' : ''}`),
      a.total ? h('div', { class: 'bar' }, parts.map(([n, c]) => (n ? h('i', { class: `c-${c}`, style: `width:${(100 * n) / a.total}%` }) : null))) : null,
      a.total ? h('div', { class: 'muted' }, [...parts, [a.notJoined, '', 'not joined']].filter(([n]) => n).map(([n, , l]) => `${n} ${l}`).join(' · ')) : null);
  });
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
    }, 'ghost'));
  }
  return holder;
}

const feedbackView = (f) => h('div', { class: 'bubble' },
  h('div', { class: 'row' }, chip(f.decision === 'completed' ? 'Complete' : 'Redo', f.decision === 'completed' ? 'green' : 'amber'), h('span', { class: 'muted' }, f.at)),
  h('div', { class: 'pre' }, f.text));

DETAIL.assignment = async ({ id, focus }) => {
  const { assignment: a, work } = await api(`/teacher/assignments/${id}`);
  const refresh = () => show();

  const row = (w) => {
    const requestId = uid();
    const feedbackBox = h('textarea', { placeholder: 'Feedback the student will receive' });
    const messageBox = h('textarea', { placeholder: 'Message to this student', hidden: true });
    const send = (decision) => async () => {
      if (!feedbackBox.value.trim()) return toast('Write a line of feedback first.');
      await api(`/teacher/work/${w.workId}/feedback`, { method: 'POST', body: { text: feedbackBox.value, decision, requestId: `${requestId}-${decision}` } });
      toast('Feedback sent');
      return refresh();
    };
    const isOpen = ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'].includes(w.status);
    const evidence = !w.linked ? 'Not joined yet' : w.status !== 'assigned' ? null : w.seen ? 'Saw it, no reply' : w.delivered ? 'Delivered, no sign they saw it' : 'Not delivered yet';
    return h('div', { class: 'card', id: `w${w.workId}` },
      h('div', { class: 'row' }, h('h3', null, w.name),
        h('span', null, w.overdue ? chip('Overdue', 'red') : w.late ? chip('Late', 'amber') : null, ' ', chip(w.statusLabel, STATUS_COLOUR[w.status]))),
      evidence ? h('div', { class: 'muted' }, evidence) : null,
      w.note && !['completed', 'cancelled', 'excused'].includes(w.status)
        ? h('div', { class: 'muted' }, w.status === 'submitted' ? `Said earlier: “${w.note}”` : `“${w.note}”`) : null,
      w.submissions.map(submissionView),
      w.feedback.map(feedbackView),
      w.status === 'submitted' ? [feedbackBox, h('div', { class: 'actions' }, button('✅ Complete', send('completed')), button('🔁 Needs redo', send('needs_revision'), 'ghost'))] : null,
      a.status === 'published' && w.status !== 'submitted' ? [
        messageBox,
        h('div', { class: 'actions' },
          isOpen && w.linked ? button('Nudge', async () => toast((await api(`/teacher/work/${w.workId}/nudge`, { method: 'POST' })).message), 'ghost') : null,
          w.linked ? button('Message', async () => {
            if (messageBox.hidden) { messageBox.hidden = false; messageBox.focus(); return; }
            if (!messageBox.value.trim()) return toast('Type a message first.');
            await api(`/teacher/work/${w.workId}/message`, { method: 'POST', body: { text: messageBox.value, requestId: uid() } });
            toast('Sent');
            return refresh();
          }, 'ghost') : null,
          isOpen ? button('Received in class', async () => { await api(`/teacher/work/${w.workId}/received`, { method: 'POST' }); return refresh(); }, 'ghost') : null),
      ] : null);
  };

  let confirmCancel = false;
  const nodes = [
    backLink(),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', null, a.title), chip(a.status === 'draft' ? 'Draft — not sent' : a.status === 'cancelled' ? 'Cancelled' : a.className, a.status === 'draft' ? 'amber' : 'grey')),
      h('div', { class: 'muted' }, `${a.className} · ${a.subject ?? ''} · due ${a.due}`),
      h('div', { class: 'pre', style: 'margin-top:8px' }, a.instructions),
      a.status !== 'cancelled' ? h('div', { class: 'actions' },
        a.status === 'draft' ? button('✅ Send to students', async () => { await api(`/teacher/assignments/${a.id}/publish`, { method: 'POST' }); toast('Sent'); return refresh(); }) : null,
        button('✏️ Edit', () => open({ type: 'form', edit: a }), 'ghost'),
        button('Cancel task', async () => {
          if (!confirmCancel) { confirmCancel = true; return toast('Tap “Cancel task” again to confirm. Students will be told.'); }
          await api(`/teacher/assignments/${a.id}/cancel`, { method: 'POST' });
          return refresh();
        }, 'danger')) : null),
    work.map(row),
  ];
  if (focus) setTimeout(() => $(`w${focus}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  return nodes;
};

DETAIL.form = async ({ edit }) => {
  const { classes } = await api('/teacher/classes');
  const requestId = uid();
  const tomorrow = new Date(Date.now() + 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const defaultDue = edit?.dueLocal ?? `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T20:00`;

  const classSelect = h('select', null, classes.map((c) => h('option', { value: c.classId, selected: c.classId === edit?.classId }, c.className)));
  const title = h('input', { maxLength: 120, value: edit?.title ?? '', placeholder: 'Exercise 4.2, Q1–Q8' });
  const instructions = h('textarea', { maxLength: 1500, value: edit?.instructions ?? '', placeholder: 'What should students do?' });
  const due = h('input', { type: 'datetime-local', value: defaultDue });
  const studentsBox = h('div', { class: 'checks' });
  const clashBox = h('div', { class: 'warn', hidden: true });

  const fillStudents = () => {
    const cls = classes.find((c) => c.classId === Number(classSelect.value));
    studentsBox.replaceChildren(...(cls?.students ?? []).map((s) =>
      h('label', null, h('input', { type: 'checkbox', checked: true, value: s.studentId }), `${s.name}${s.linked ? '' : ' (not joined yet)'}`)));
  };
  const checkClash = async () => {
    const r = await api(`/teacher/workload?classId=${classSelect.value}&due=${encodeURIComponent(due.value)}&exclude=${edit?.id ?? 0}`).catch(() => ({ clashes: [] }));
    clashBox.hidden = !r.clashes.length;
    clashBox.textContent = r.clashes.length ? `⚠️ This class already has ${r.clashes.length} task(s) due that day: ${r.clashes.map((c) => `${c.title}${c.teacher ? ` (${c.teacher})` : ''}`).join(', ')}` : '';
  };
  classSelect.addEventListener('change', () => { fillStudents(); checkClash(); });
  due.addEventListener('change', checkClash);
  fillStudents();
  checkClash();

  const submit = button(edit ? 'Save changes' : 'Send to students', async () => {
    if (!title.value.trim() || !instructions.value.trim()) return toast('Add a title and instructions.');
    if (edit) {
      const r = await api(`/teacher/assignments/${edit.id}`, { method: 'PATCH', body: { title: title.value, instructions: instructions.value, dueLocal: due.value } });
      toast(r.changed ? (edit.status === 'draft' ? 'Saved' : 'Saved. Students who have it are being told.') : 'Nothing changed.');
      return open({ type: 'assignment', id: edit.id });
    }
    const checked = [...studentsBox.querySelectorAll('input:checked')].map((i) => Number(i.value));
    if (!checked.length) return toast('Pick at least one student.');
    const r = await api('/teacher/assignments', { method: 'POST', body: { classId: Number(classSelect.value), title: title.value, instructions: instructions.value, dueLocal: due.value, studentIds: checked, requestId } });
    const absent = r.unlinked?.length ?? 0;
    toast(r.status === 'already' ? 'Already sent' : `Sent to ${r.recipients} student(s)${absent ? `. ${absent} not joined yet` : ''}`);
    return open({ type: 'assignment', id: r.assignmentId });
  });

  return [
    backLink(),
    h('h2', null, edit ? 'Edit task' : 'New task'),
    edit ? null : [h('label', null, 'Class'), classSelect],
    h('label', null, 'Title'), title,
    h('label', null, 'Instructions'), instructions,
    h('label', null, 'Due (school time)'), due,
    clashBox,
    edit ? null : [h('label', null, 'Students'), studentsBox],
    h('div', { class: 'actions' }, submit),
  ];
};

function rosterCard(s, extra) {
  let confirmed = !s.linked; // unlinking a joined student needs a second tap
  return h('div', { class: 'item' },
    h('div', { class: 'row' }, h('div', null, s.name), s.linked ? chip('Joined', 'green') : chip('Not joined', 'grey')),
    !s.linked && s.link ? h('div', { class: 'muted pre' }, s.code) : null,
    h('div', { class: 'actions' },
      !s.linked && s.link ? button('Copy invite link', () => copy(s.link), 'ghost') : null,
      button(s.linked ? 'Reset link' : 'New code', async () => {
        if (!confirmed) { confirmed = true; return toast(`Tap again to unlink ${s.name}'s phone and issue a new code.`); }
        const r = await api(`/students/${s.studentId}/reinvite`, { method: 'POST' });
        toast(`New code: ${r.code}`);
        return show();
      }, 'ghost'),
      extra));
}

function addStudentsForm(classId) {
  const box = h('textarea', { placeholder: 'One name per line' });
  return h('div', { class: 'item' }, h('label', null, 'Add students'), box,
    h('div', { class: 'actions' }, button('Add & create invites', async () => {
      const names = box.value.split('\n').map((x) => x.trim()).filter(Boolean);
      const r = await api(`/classes/${classId}/students`, { method: 'POST', body: { names } });
      toast(`Added ${r.added.length}`);
      return show();
    })));
}

VIEWS['teacher.class'] = async () => {
  const { classes } = await api('/teacher/classes');
  return classes.map((c) => h('div', { class: 'card' },
    h('h3', null, c.className),
    c.students.length ? c.students.map((s) => rosterCard(s)) : h('p', { class: 'muted' }, 'No students yet.'),
    addStudentsForm(c.classId)));
};

VIEWS['teacher.activity'] = async () => {
  const { events } = await api('/teacher/activity');
  if (!events.length) return empty('Nothing has happened yet.');
  return h('div', { class: 'card' }, events.map((e) => h('div', { class: 'item' },
    h('div', { class: 'row' }, h('div', null, [EVENT_LABEL[e.type] ?? e.type.replaceAll('_', ' '), e.student].filter(Boolean).join(' · ')), h('span', { class: 'muted when' }, e.at)),
    h('div', { class: 'muted' }, [e.className, eventDetail(e)].filter(Boolean).join(' · ')))));
};

// --------------------------------------------------------------- student ---
const CLOSED = 'This one is already submitted or closed.';

function workCard(w, actions) {
  const noteBox = h('textarea', { placeholder: 'What is confusing?', hidden: true });
  const answerBox = h('textarea', { placeholder: 'Type your answer', hidden: true });
  const requestId = uid();
  const act = (action, note) => api(`/student/work/${w.workId}/action`, { method: 'POST', body: { action, ...(note ? { note } : {}) } });
  const done = async (msg) => { toast(msg); await show(); };
  return h('div', { class: 'card' },
    h('div', { class: 'row' }, h('h3', null, w.title), h('span', null, w.overdue ? chip('Overdue', 'red') : null, ' ', chip(w.statusLabel, STATUS_COLOUR[w.status]))),
    h('div', { class: 'muted' }, [w.subject, w.teacher, `due ${w.due}`].filter(Boolean).join(' · ')),
    h('div', { class: 'pre', style: 'margin-top:8px' }, w.instructions),
    w.submissions.map(submissionView),
    w.feedback.map(feedbackView),
    actions ? [
      noteBox, answerBox,
      h('div', { class: 'actions' },
        w.status === 'assigned' ? button('Got it ✅', async () => done((await act('acknowledge')).ok ? 'Noted' : 'Already noted')) : null,
        w.status !== 'submitted' ? button('Working on it', async () => done((await act('progress')).ok ? 'Good going' : CLOSED), 'ghost') : null,
        w.status !== 'submitted' ? button("I'm stuck", async () => {
          if (noteBox.hidden) { noteBox.hidden = false; noteBox.focus(); return toast('Say what is confusing, then tap again.'); }
          return done((await act('block', noteBox.value.trim())).ok ? 'Your teacher has been told' : CLOSED);
        }, 'ghost') : null,
        button(w.status === 'submitted' ? 'Add more' : 'Type answer', async () => {
          if (answerBox.hidden) { answerBox.hidden = false; answerBox.focus(); return; }
          if (!answerBox.value.trim()) return toast('Type your answer first.');
          const { result } = await api(`/student/work/${w.workId}/submit`, { method: 'POST', body: { text: answerBox.value, requestId } });
          return done(result === 'closed' ? CLOSED : result === 'duplicate' ? 'You already sent that' : 'Submitted ✅');
        }, 'ghost')),
    ] : null);
}

VIEWS['student.todo'] = async () => {
  const { todo, done } = await api(`/student/${hatId()}/work`);
  const waiting = done.filter((w) => w.status === 'submitted');
  return [
    todo.length ? todo.map((w) => workCard(w, true)) : empty('Nothing due. 🎉'),
    waiting.length ? [h('h2', null, 'Sent, waiting for your teacher'), waiting.map((w) => workCard(w, true))] : null,
    todo.length ? h('div', { class: 'card muted' }, 'To send a photo, file or voice note, go back to the chat and send it there. ',
      tg?.close ? button('Go to chat', async () => tg.close(), 'ghost') : null) : null,
  ];
};

VIEWS['student.done'] = async () => {
  const { done } = await api(`/student/${hatId()}/work`);
  const finished = done.filter((w) => w.status !== 'submitted');
  return finished.length ? finished.map((w) => workCard(w, false)) : empty('Finished work and feedback will show here.');
};

// ----------------------------------------------------------- coordinator ---
VIEWS['coordinator.classes'] = async () => {
  const data = await api(`/coordinator/schools/${hatId()}`);
  const name = h('input', { placeholder: 'e.g. 8C', maxLength: 20 });
  return [
    h('h2', null, data.school.name),
    data.classes.map((c) => h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', null, c.name), c.fallingBehind ? chip('Falling behind', 'red') : c.stuck ? chip(`${c.stuck} stuck`, 'amber') : null),
      c.teachers || !c.invited ? h('div', { class: 'muted' }, c.teachers ?? 'No teacher yet') : null,
      c.invited ? h('div', { class: 'muted' }, `Invited, not joined: ${c.invited}`) : null,
      h('div', { class: 'stats' },
        [[`${c.linked}/${c.students}`, 'joined'], [c.openTasks, 'open tasks'], [c.completionRate == null ? '—' : `${c.completionRate}%`, 'handed in*'],
          [c.overdue, 'overdue'], [c.stuck, 'stuck'], [c.silent, 'no reply']].map(([n, l]) => h('div', { class: 'stat' }, h('b', null, n), h('span', null, l)))),
      h('div', { class: 'actions' }, button('Students & teachers', () => open({ type: 'class', schoolId: hatId(), classId: c.classId, name: c.name, classes: data.classes }), 'ghost')))),
    data.classes.length ? h('p', { class: 'muted' }, '* Share of work that fell due in the last 7 days and was handed in. “—” means nothing fell due.') : null,
    h('div', { class: 'card' }, h('label', null, 'New class'), name, h('div', { class: 'actions' }, button('Create class', async () => {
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
    const select = h('select', { style: 'width:auto' }, h('option', { value: '' }, 'Move to…'), others.map((c) => h('option', { value: c.classId }, c.name)));
    select.addEventListener('change', async () => {
      if (!select.value) return;
      try { await api(`/coordinator/students/${s.studentId}/move`, { method: 'POST', body: { classId: Number(select.value) } }); toast(`${s.name} moved`); await show(); }
      catch (err) { toast(err.message); }
    });
    return select;
  };
  return [
    backLink(),
    h('div', { class: 'card' }, h('h3', null, `${name} · students`), students.map((s) => rosterCard(s, mover(s))), addStudentsForm(classId)),
    h('div', { class: 'card' }, h('h3', null, 'Invite a teacher'), h('label', null, 'Name'), teacherName, h('label', null, 'Subject'), subject,
      h('div', { class: 'actions' }, button('Create invite', async () => {
        const r = await api(`/coordinator/classes/${classId}/teachers`, { method: 'POST', body: { name: teacherName.value, subject: subject.value } });
        result.textContent = `${r.code}\n${r.link}`;
        return copy(r.link);
      })), result),
  ];
};

VIEWS['coordinator.people'] = async () => {
  const data = await api(`/coordinator/schools/${hatId()}`);
  const start = h('input', { type: 'time', value: data.school.quietStart });
  const end = h('input', { type: 'time', value: data.school.quietEnd });
  return [
    h('h2', null, 'Staff invites not used yet'),
    data.staffInvites.length ? data.staffInvites.map((i) => h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', null, i.name), chip(i.kind)),
      h('div', { class: 'muted' }, [i.className, i.subject, i.code].filter(Boolean).join(' · ')),
      h('div', { class: 'actions' }, button('Copy invite link', () => copy(i.link), 'ghost')))) : empty('None.'),
    h('h2', null, 'Quiet hours'),
    h('div', { class: 'card' }, h('div', { class: 'muted' }, 'No bot-initiated messages in this window. Same start and end turns it off.'),
      h('label', null, 'From'), start, h('label', null, 'Until'), end,
      h('div', { class: 'actions' }, button('Save', async () => {
        await api(`/coordinator/schools/${hatId()}/settings`, { method: 'POST', body: { quietStart: start.value, quietEnd: end.value } });
        toast('Saved');
      }))),
  ];
};

VIEWS['coordinator.health'] = async () => {
  const { health } = await api(`/coordinator/schools/${hatId()}`);
  return [
    h('div', { class: 'stats' },
      [[health.pendingMessages, 'messages waiting'], [health.failedMessages, 'failed (7d)'], [health.modelFailures24h, 'AI failures (24h)']]
        .map(([n, l]) => h('div', { class: 'stat card' }, h('b', null, n), h('span', null, l)))),
    h('p', { class: 'muted center' }, `Background job last ran: ${health.lastJobRun ?? 'not yet'}`),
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
async function start() {
  try {
    state.me = await api('/me');
  } catch (err) {
    $('view').replaceChildren(empty(err.message));
    return;
  }
  const list = hats(state.me);
  if (!list.length) {
    $('view').replaceChildren(empty('You are not linked to a school yet. Send your invite code to the bot first.'));
    return;
  }
  // Start on whoever the chat is set to (/switch), else the first choice.
  const acting = state.me.actingAs?.startsWith('student:') ? state.me.actingAs
    : state.me.actingAs?.startsWith('teacher:') ? state.me.actingAs : null;
  state.hat = list.find((x) => x.key === acting)?.key ?? list[0].key;
  state.tab = TABS[role()][0][0];

  const assignment = Number(params.get('assignment'));
  if (role() === 'teacher' && assignment) state.detail = { type: 'assignment', id: assignment };
  else if (role() === 'teacher' && params.get('new')) state.detail = { type: 'form' };
  await show();
}
start();
