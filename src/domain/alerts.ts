// What needs each person's attention, and what has happened since they last looked: the app's
// Alerts tab, the number on it, and the number on each of a student's subject tiles.
//
// Nothing here is new data. It is read from what we already keep: a student's work and feedback and
// the messages we queued for them, a teacher's triage, a school's rosters. Only "when did this person
// last look" is stored, as a small note in `settings`, so there is no schema change.
//
// Two things make an item count towards a number:
//   action  it still waits on the person (a redo, something overdue or due within a day)
//   new     it happened since they last looked (a task, a reminder, feedback, a message)
// A teacher's and a coordinator's items are all things to act on, so for them every item counts.

import { getSetting, many, marks, nowIso, setSetting } from '../lib/db';
import { formatWhen } from '../lib/time';
import { teacherNameSql, type Principal, type StudentProfile } from './access';
import { findGaps, requestsInSchool } from './covers';
import { classOverview } from './school';
import { feedbackShown, isOpen, isOverdue, OPEN_STATUSES, SHOW_IN_CLASS } from './status';
import { buildTriage } from './triage';
import { isCatchUp } from './transfer';
import { untilLine } from '../messaging/render';

export type Tone = 'red' | 'amber' | 'blue' | 'green' | 'grey';

export interface AlertItem {
  id: string;
  kind: string;
  tone: Tone;
  title: string;
  detail: string | null;
  subject: string | null;
  className: string | null;
  at: string | null;
  new: boolean;
  action: boolean;
  workId?: number;
  assignmentId?: number;
  /** For a teacher's "moved in" item: the student it is about. */
  studentId?: number;
  /** Where the app takes you from a coordinator's item. */
  link?: 'people' | 'classes';
}

export interface AlertList {
  items: AlertItem[];
  /** The number on the tab: items that are new or still waiting. */
  count: number;
  /** The same count for each of a student's subjects (lower case; "" is work with no subject). */
  bySubject: Record<string, number>;
}

/** How far back the feed looks. Work still open is always included. */
export const HORIZON_DAYS = 21;
const MAX_ITEMS = 60;
const DUE_SOON_HOURS = 24;

const snippet = (text: unknown, max = 140) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};
const json = (raw: string): Record<string, any> => { try { return JSON.parse(raw || '{}'); } catch { return {}; } };
const keyOf = (subject: string | null | undefined) => (subject ?? '').trim().toLowerCase();

// ---- when they last looked ----

/** "*" is the whole list; any other key is one subject, which a student opens on its own. */
type Seen = Record<string, string>;
const seenKey = (userId: number, scope: string) => `seen:${userId}:${scope}`;

async function loadSeen(db: D1Database, userId: number, scope: string): Promise<Seen> {
  const raw = await getSetting(db, seenKey(userId, scope));
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

const lastLooked = (seen: Seen, subject: string | null) => [seen['*'], seen[keyOf(subject)]].filter(Boolean).sort().pop() ?? '';

/** `subject` null is the whole list. Looking at one subject leaves the others as they were. */
export async function markLooked(db: D1Database, userId: number, scope: string, subject: string | null, now: Date = new Date()) {
  const seen = await loadSeen(db, userId, scope);
  seen[subject === null ? '*' : keyOf(subject)] = nowIso(now);
  // A subject's mark means nothing once the whole list was looked at later: keep the note small.
  for (const k of Object.keys(seen)) if (k !== '*' && seen['*'] && seen[k] <= seen['*']) delete seen[k];
  await setSetting(db, seenKey(userId, scope), JSON.stringify(seen));
}

export const studentScope = (studentId: number) => `student:${studentId}`;
export const teacherScope = (p: Principal) => `teacher:${p.only ?? '*'}`;
export const coordinatorScope = (schoolId: number) => `coordinator:${schoolId}`;

const TONE_ORDER: Record<Tone, number> = { red: 0, amber: 1, blue: 2, green: 3, grey: 4 };
/** What still waits on them comes first (the most urgent kind first), then the rest, newest first. */
const byUrgency = (a: AlertItem, b: AlertItem) =>
  Number(b.action) - Number(a.action)
  || (a.action ? TONE_ORDER[a.tone] - TONE_ORDER[b.tone] : 0)
  || (b.at ?? '').localeCompare(a.at ?? '');

function summarise(items: AlertItem[]): AlertList {
  const counted = items.filter((i) => i.new || i.action);
  const bySubject: Record<string, number> = {};
  for (const i of counted) bySubject[keyOf(i.subject)] = (bySubject[keyOf(i.subject)] ?? 0) + 1;
  return { items: items.slice(0, MAX_ITEMS), count: counted.length, bySubject };
}

// ---- a student ----

/** What a student is told when their subject changes hands for a while, or when they move into a section (the same facts as the message). */
function sectionNotice(kind: string, p: Record<string, any>, className: string | null): { kind: string; title: string; detail: string | null } {
  if (kind === 'cover_start') {
    return {
      kind: 'cover', title: `${p.subject}: ${p.cover} is your teacher for now`,
      detail: [p.absent ? `${p.absent} is away` : null, `until ${untilLine(p)}`, 'Your homework stays as it is'].filter(Boolean).join(' · '),
    };
  }
  if (kind === 'cover_end') {
    const [title, detail] =
      p.how === 'returned' ? [`${p.subject}: ${p.name} is back`, `${p.cover}'s cover is over`]
      : p.how === 'joined' ? [`${p.subject}: ${p.name} is your new teacher`, `${p.cover}'s cover is over`]
      : p.how === 'dated' ? [`${p.subject}: ${p.cover}'s cover has ended`, 'It came to its planned end. Your school will tell you who takes it next']
      : [`${p.subject}: ${p.cover} no longer covers`, 'Your school will tell you who takes it next'];
    return { kind: 'cover', title, detail: `${detail}${className ? ` · ${className}` : ''}` };
  }
  const late = Number(p.late ?? 0);
  const left = Number(p.skipped ?? 0);
  return {
    kind: 'moved', title: `Welcome ${p.back ? 'back to' : 'to'} ${p.to ?? 'your section'}`,
    detail: [
      late ? `${late} earlier ${late === 1 ? 'task is' : 'tasks are'} on your list to catch up. None of them is late` : null,
      left ? `${left} left out as work you already did` : null,
    ].filter(Boolean).join(' · ') || null,
  };
}

interface WorkRow {
  work_id: number; status: string; assignment_id: number; title: string; subject: string | null; due_at: string; enrolled_at: string | null;
  a_status: string; published_at: string; cancelled_at: string | null; teacher: string | null; done_at: string;
}

/**
 * Everything that happened to this student's work, with what still waits on them marked. `only`
 * narrows it to one subject ("" is the work that has no subject); the counts are still for all.
 */
export async function studentAlerts(
  db: D1Database, userId: number, student: StudentProfile, opts: { subject?: string | null; now?: Date } = {},
): Promise<AlertList> {
  const now = opts.now ?? new Date();
  const since = nowIso(new Date(now.getTime() - HORIZON_DAYS * 86_400_000));
  const tz = student.timezone;
  const first = student.name.split(' ')[0];

  const work = await many<WorkRow>(
    db,
    `SELECT w.id AS work_id, w.status, a.id AS assignment_id, a.title, a.subject, a.due_at, a.status AS a_status, e.started_at AS enrolled_at,
            COALESCE(a.published_at, a.created_at) AS published_at, a.cancelled_at, ${teacherNameSql('a')} AS teacher,
            COALESCE(w.reviewed_at, w.updated_at) AS done_at
       FROM work w JOIN assignments a ON a.id = w.assignment_id
       LEFT JOIN enrolments e ON e.student_id = w.student_id AND e.class_id = a.class_id AND e.active = 1
      WHERE w.student_id = ? AND a.status IN ('published','cancelled') AND w.status <> 'excused'
        AND (COALESCE(a.published_at, a.created_at) > ? OR w.status IN (${marks(OPEN_STATUSES.length)}))
      ORDER BY COALESCE(a.published_at, a.created_at) DESC LIMIT 120`,
    student.studentId, since, ...OPEN_STATUSES,
  );
  const feedback = await many<{ id: number; work_id: number; text: string; decision: string; created_at: string }>(
    db,
    `SELECT f.id, f.work_id, f.text, f.decision, f.created_at FROM feedback f JOIN work w ON w.id = f.work_id
      WHERE w.student_id = ? AND f.created_at > ? ORDER BY f.id DESC LIMIT 60`,
    student.studentId, since,
  );
  // Waiting in quiet hours still counts: the app is looked at when the student chooses, not at night.
  const messages = await many<{ id: number; kind: string; work_id: number | null; payload: string; at: string }>(
    db,
    `SELECT o.id, o.kind, o.work_id, o.payload, COALESCE(o.sent_at, o.created_at) AS at FROM outbox o
      WHERE o.student_id = ? AND o.kind IN ('reminder','change','teacher_note','cover_start','cover_end','catch_up') AND o.status IN ('sent','pending','sending') AND o.created_at > ?
      ORDER BY o.id DESC LIMIT 80`,
    student.studentId, since,
  );
  const seen = await loadSeen(db, userId, studentScope(student.studentId));
  const looked = (subject: string | null) => lastLooked(seen, subject);

  const byWork = new Map(work.map((w) => [w.work_id, w]));
  const items: AlertItem[] = [];
  const base = (r: WorkRow) => ({ subject: r.subject, className: student.className, workId: r.work_id, assignmentId: r.assignment_id });
  const what = (r: WorkRow) => (r.subject ? `${r.subject} ` : '');

  for (const r of work) {
    if (r.a_status === 'cancelled') {
      const at = r.cancelled_at ?? r.published_at;
      items.push({ ...base(r), id: `cancelled:${r.work_id}`, kind: 'cancelled', tone: 'grey', title: `Cancelled: ${r.title}`, detail: `${what(r)}You do not need to hand this in.`.trim(), at, new: at > looked(r.subject), action: false });
      continue;
    }
    const overdue = isOverdue(r.status, r.due_at, now);
    // Past due before they joined this section (they moved in): theirs to catch up on, not late.
    const catchUp = overdue && isCatchUp(r.due_at, r.enrolled_at);
    const dueSoon = !overdue && ['assigned', 'acknowledged', 'in_progress'].includes(r.status) && new Date(r.due_at).getTime() - now.getTime() <= DUE_SOON_HOURS * 3_600_000;
    // A new task is "new" only until they have answered it, looked at the subject, or something more urgent says it better.
    items.push({
      ...base(r), id: `task:${r.work_id}`, kind: 'new_task', tone: 'blue',
      title: `New ${what(r)}homework: ${r.title}`,
      detail: [r.teacher ? `From ${r.teacher}` : null, `due ${formatWhen(r.due_at, tz)}`].filter(Boolean).join(' · '),
      at: r.published_at, new: r.status === 'assigned' && !overdue && !dueSoon && r.published_at > looked(r.subject), action: false,
    });
    if (overdue) {
      items.push(catchUp
        ? { ...base(r), id: `overdue:${r.work_id}`, kind: 'overdue', tone: 'amber', title: `Catch up: ${r.title}`, detail: `${what(r)}was due ${formatWhen(r.due_at, tz)}, before you joined ${student.className ?? 'this class'}. Not late.`.trim(), at: r.due_at, new: false, action: true }
        : { ...base(r), id: `overdue:${r.work_id}`, kind: 'overdue', tone: 'red', title: `Overdue: ${r.title}`, detail: `${what(r)}was due ${formatWhen(r.due_at, tz)}`.trim(), at: r.due_at, new: false, action: true });
    } else if (dueSoon) {
      items.push({ ...base(r), id: `due:${r.work_id}`, kind: 'due_soon', tone: 'amber', title: `Due soon: ${r.title}`, detail: `${what(r)}due ${formatWhen(r.due_at, tz)}`.trim(), at: r.due_at, new: false, action: true });
    }
  }

  const latest = new Map<number, number>();
  for (const f of feedback) if (!latest.has(f.work_id)) latest.set(f.work_id, f.id);
  for (const f of feedback) {
    const r = byWork.get(f.work_id);
    if (!r) continue;
    if (!feedbackShown(r.status, r.done_at, now)) continue; // work finished more than a week ago: only its line in the log is left
    const redo = f.decision === 'needs_revision';
    const waiting = redo && r.status === 'needs_revision' && latest.get(f.work_id) === f.id; // still theirs to redo
    items.push({
      ...base(r), id: `feedback:${f.id}`, kind: redo ? 'redo' : 'feedback', tone: redo ? 'amber' : 'green',
      title: redo ? `Please redo: ${r.title}` : `Marked complete: ${r.title}`,
      detail: [r.teacher ? `From ${r.teacher}` : null, snippet(f.text)].filter(Boolean).join(' · '),
      at: f.created_at, new: !waiting && f.created_at > looked(r.subject), action: waiting,
    });
  }

  for (const m of messages) {
    const payload = json(m.payload);
    // Notices about the section rather than one task: a teacher covering a subject for now, and a move into a section.
    if (m.kind === 'cover_start' || m.kind === 'cover_end' || m.kind === 'catch_up') {
      const note = sectionNotice(m.kind, payload, student.className);
      items.push({ id: `${note.kind}:${m.id}`, tone: 'blue', subject: payload.subject ?? null, className: student.className, at: m.at, new: m.at > looked(payload.subject ?? null), action: false, ...note });
      continue;
    }
    const r = m.work_id ? byWork.get(m.work_id) : undefined;
    if (!r) continue;
    const fresh = m.at > looked(r.subject);
    if (m.kind === 'reminder') {
      items.push({
        ...base(r), id: `reminder:${m.id}`, kind: 'reminder', tone: 'amber',
        title: snippet(String(payload.text ?? 'Reminder').replace('{name}', first)) || 'Reminder',
        detail: [r.subject, r.title].filter(Boolean).join(' · '), at: m.at,
        // Not worth a number once the work is handed in.
        new: isOpen(r.status) && fresh, action: false,
      });
    } else if (m.kind === 'change') {
      const lines = [
        payload.oldDue ? `Due ${formatWhen(payload.oldDue, tz)} → ${formatWhen(r.due_at, tz)}` : null,
        payload.instructionsChanged ? 'New instructions' : null,
        payload.titleChanged ? 'New name' : null,
      ].filter(Boolean);
      items.push({ ...base(r), id: `change:${m.id}`, kind: 'change', tone: 'blue', title: `Changed: ${r.title}`, detail: [r.subject, ...lines].filter(Boolean).join(' · '), at: m.at, new: fresh, action: false });
    } else {
      items.push({
        ...base(r), id: `note:${m.id}`, kind: 'message', tone: 'blue',
        title: `${r.teacher ?? 'Your teacher'} sent you a message`, detail: [r.title, snippet(payload.text)].filter(Boolean).join(' · '), at: m.at, new: fresh, action: false,
      });
    }
  }

  items.sort(byUrgency);
  const list = summarise(items);
  if (opts.subject == null) return list;
  const only = keyOf(opts.subject);
  return { ...list, items: items.filter((i) => keyOf(i.subject) === only).slice(0, MAX_ITEMS) };
}

export interface SubjectTile {
  /** The subject as the school writes it, or null for work that has none. */
  subject: string | null;
  label: string;
  teacher: string | null;
  open: number;
  overdue: number;
  /** Open and already past due when they joined the section: not counted as overdue. */
  catchUp: number;
  waiting: number;
  done: number;
  next: { title: string; dueAt: string; due: string } | null;
  alerts: number;
}

/**
 * One tile per subject of the student's section, with who teaches it, and the number of things
 * waiting on them in it. A subject shows even before its first task, and one with tasks but no
 * teacher at the moment shows that honestly.
 */
export async function studentSubjects(db: D1Database, userId: number, student: StudentProfile, now: Date = new Date()) {
  type Teacher = { subject: string | null; display_name: string };
  const [alerts, staff, rows] = await Promise.all([
    studentAlerts(db, userId, student, { now }),
    student.classId == null ? Promise.resolve<Teacher[]>([]) : many<Teacher>(
      db, `SELECT subject, display_name FROM staff WHERE class_id = ? AND role = 'teacher' ORDER BY id`, student.classId),
    many<{ subject: string | null; status: string; title: string; due_at: string; enrolled_at: string | null }>(
      db,
      `SELECT a.subject, w.status, a.title, a.due_at, e.started_at AS enrolled_at FROM work w JOIN assignments a ON a.id = w.assignment_id
        LEFT JOIN enrolments e ON e.student_id = w.student_id AND e.class_id = a.class_id AND e.active = 1
        WHERE w.student_id = ? AND a.status = 'published' AND w.status NOT IN ('excused','cancelled')
        ORDER BY a.due_at DESC LIMIT 300`,
      student.studentId),
  ]);

  const tiles = new Map<string, SubjectTile>();
  const tile = (subject: string | null) => {
    const key = keyOf(subject);
    let t = tiles.get(key);
    if (!t) tiles.set(key, (t = { subject, label: subject || 'General', teacher: null, open: 0, overdue: 0, catchUp: 0, waiting: 0, done: 0, next: null, alerts: 0 }));
    return t;
  };
  for (const s of staff) if (s.subject) tile(s.subject);
  for (const r of rows) tile(r.subject);

  // A teacher with no subject of their own takes every subject nobody else holds.
  const names = (subject: string | null) => [...new Set(staff.filter((s) => keyOf(s.subject) === keyOf(subject) && s.subject).map((s) => s.display_name))];
  const generalist = [...new Set(staff.filter((s) => !s.subject).map((s) => s.display_name))];
  for (const t of tiles.values()) {
    const own = names(t.subject);
    t.teacher = (own.length ? own : generalist).join(' & ') || null;
    t.alerts = alerts.bySubject[keyOf(t.subject)] ?? 0;
  }
  for (const r of [...rows].reverse()) { // soonest due first
    const t = tile(r.subject);
    if (isOpen(r.status)) {
      t.open++;
      if (isOverdue(r.status, r.due_at, now)) { if (isCatchUp(r.due_at, r.enrolled_at)) t.catchUp++; else t.overdue++; }
      if (!t.next) t.next = { title: r.title, dueAt: r.due_at, due: formatWhen(r.due_at, student.timezone) };
    } else if (r.status === 'submitted') t.waiting++;
    else if (r.status === 'completed') t.done++;
  }

  const subjects = [...tiles.values()].sort((a, b) => Number(a.subject == null) - Number(b.subject == null) || a.label.localeCompare(b.label));
  return { subjects, count: alerts.count, latest: alerts.items.filter((i) => i.new || i.action).slice(0, 3) };
}

// ---- a teacher ----

/**
 * What a teacher should look at now: someone stuck, a question, work to check, a file that would
 * not send. These are the "Talk to" rules narrowed to what cannot wait; the rest stays on Today.
 */
export async function teacherAlerts(db: D1Database, p: Principal, now: Date = new Date()): Promise<AlertList> {
  const triage = await buildTriage(db, p, now);
  const looked = (await loadSeen(db, p.user.id, teacherScope(p)))['*'] ?? '';
  const items: AlertItem[] = [];

  for (const person of triage.needsYou) {
    for (const i of person.items) {
      const inClass = i.code === 'cant_upload' && i.note === SHOW_IN_CLASS;
      const quote = i.note && !inClass ? ` · “${snippet(i.note, 120)}”` : '';
      const detail = `${i.title} · ${person.className}${quote}`;
      const common = { detail, subject: null, className: person.className, at: i.at, new: !!i.at && i.at > looked, action: true, workId: i.workId, assignmentId: i.assignmentId };
      if (i.code === 'stuck') items.push({ ...common, id: `stuck:${i.workId}`, kind: 'stuck', tone: 'red', title: `${person.name} is stuck` });
      else if (i.code === 'question') items.push({ ...common, id: `question:${i.workId}`, kind: 'question', tone: 'amber', title: `${person.name} asked a question` });
      else if (i.code === 'not_received') items.push({ ...common, id: `resent:${i.workId}`, kind: 'not_received', tone: 'amber', title: `${person.name} says they never got it` });
      else if (i.code === 'cant_upload') items.push({ ...common, id: `file:${i.workId}`, kind: 'cant_upload', tone: 'blue', title: inClass ? `${person.name} will show it in class` : `${person.name} cannot send the file` });
      else if (i.code === 'moved_in') items.push({ ...common, id: `moved:${person.studentId}`, kind: 'moved', studentId: person.studentId, tone: 'blue', title: `${person.name} ${i.label.charAt(0).toLowerCase()}${i.label.slice(1)}`, detail: `${i.title} · ${person.className}` });
    }
  }
  for (const r of triage.toReview) {
    items.push({
      id: `review:${r.workId}`, kind: 'review', tone: 'amber', title: `${r.name} handed in work`, detail: `${r.title} · ${r.className}`,
      subject: null, className: r.className, at: r.submittedAt, new: !!r.submittedAt && r.submittedAt > looked, action: true, workId: r.workId, assignmentId: r.assignmentId,
    });
  }
  items.sort(byUrgency);
  return { items: items.slice(0, MAX_ITEMS), count: items.length, bySubject: {} };
}

// ---- the coordinator ----

/** What the school's coordinator should act on: counts and subjects, never what a child wrote. */
export async function coordinatorAlerts(db: D1Database, schoolId: number, now: Date = new Date()): Promise<AlertList> {
  const [gaps, classes, asked] = await Promise.all([findGaps(db, schoolId), classOverview(db, schoolId, now), requestsInSchool(db, schoolId)]);
  const items: AlertItem[] = [];
  for (const g of gaps) {
    // A teacher who has been asked and has not answered yet is the next step; until then nothing moves.
    const waitingOn = asked.find((r) => r.status === 'pending' && r.classId === g.classId && keyOf(r.subject) === keyOf(g.subject));
    items.push({
      id: `vacancy:${g.classId}:${keyOf(g.subject)}`, kind: 'vacancy', tone: 'red', title: `${g.subject} in ${g.className} has no teacher`,
      detail: `${g.tasks === 1 ? '1 task' : `${g.tasks} tasks`} open${g.waiting ? `, ${g.waiting === 1 ? '1 alert' : `${g.waiting} alerts`} waiting` : ''}. ${waitingOn ? `Waiting for ${waitingOn.teacherName} to accept the cover.` : 'Ask a teacher to cover it, or add one.'}`,
      subject: g.subject, className: g.className, at: null, new: false, action: true, link: 'people',
    });
  }
  for (const c of classes.filter((x) => x.fallingBehind)) {
    items.push({
      id: `behind:${c.classId}`, kind: 'behind', tone: 'amber', title: `${c.name} is falling behind`,
      detail: `${c.completionRate}% of due work handed in · ${c.overdue} overdue · ${c.stuck} stuck`,
      subject: null, className: c.name, at: null, new: false, action: true, link: 'classes',
    });
  }
  items.sort(byUrgency);
  return { items, count: items.length, bySubject: {} };
}
