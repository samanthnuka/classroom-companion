// The one thing built to be great: "who do I need to talk to, and why?"
// It separates the cases a WhatsApp group cannot: could not get it, no sign of seeing it,
// saw it but silent, stuck, done on paper. Computed entirely by rules from stored facts.

import { many, marks, nowIso } from '../lib/db';
import { formatWhen } from '../lib/time';
import { POLICY } from '../policy';
import { managedFilter, type Principal } from './access';
import { isOpen, OPEN_STATUSES, SHOW_IN_CLASS, STATUS_LABEL, type WorkStatus } from './status';
import { isCatchUp } from './transfer';

export interface TriageItem {
  workId: number;
  assignmentId: number;
  title: string;
  due: string;
  code: string;
  label: string;
  note: string | null;
  score: number;
  /** When it happened, for the reasons that are an event (stuck, a question, a file that would not send). */
  at: string | null;
}
export interface TriagePerson {
  studentId: number;
  name: string;
  className: string;
  score: number;
  items: TriageItem[];
}
export interface ReviewItem { workId: number; assignmentId: number; studentId: number; name: string; className: string; title: string; submittedAt: string | null }
/** One student, for the lists behind the numbers on the home screen. */
export interface StudentRef { studentId: number; name: string; className: string }
/** What students did in the last 24 hours. */
export interface Recent { handedIn: number; stuck: number; asked: number }
export interface Triage {
  needsYou: TriagePerson[]; toReview: ReviewItem[]; noReply: string[]; notJoined: string[]; onTrack: number; total: number; recent: Recent;
  /** The students behind "on track", "no reply" and "not joined yet", so a tile can open its list. */
  students: { onTrack: StudentRef[]; noReply: StudentRef[]; notJoined: StudentRef[] };
}

interface Row {
  work_id: number; status: WorkStatus; flag: string | null; note: string | null; delivered_at: string | null; seen_at: string | null;
  submitted_at: string | null; blocked_at: string | null; flag_at: string | null;
  assignment_id: number; title: string; due_at: string; student_id: number; student_name: string;
  user_id: number | null; reachable: number | null; class_name: string; timezone: string;
  /** When the student joined this section (null when they are not in it now), and the section they came from if that was recent. */
  enrolled_at?: string | null;
  moved_from?: string | null;
}

/** A student who has just moved into the section ranks just under "stuck": they are new, behind, and nobody has met them yet. */
export const MOVED_IN_SCORE = 97;

const HOUR = 3600_000;
const DUE_SOON_FOR_TRIAGE_HOURS = 30; // "tomorrow" as seen at 7 am

/** Why this piece of work needs the teacher, or null if it does not. Higher score = talk to them first. */
export function reasonFor(r: Row, now: Date): { code: string; label: string; score: number } | null {
  const open = isOpen(r.status);
  const hoursLeft = (new Date(r.due_at).getTime() - now.getTime()) / HOUR;
  const overdue = open && hoursLeft < 0;

  if (r.status === 'blocked') {
    if (r.blocked_at) return { code: 'stuck', label: r.note ? `Stuck: ${r.note}` : 'Stuck', score: 100 };
    // A reply does not hand the work in: once it is late it ranks with the other late work.
    return overdue
      ? { code: 'overdue_stuck', label: 'Overdue: stuck, you replied, still not handed in', score: 80 }
      : { code: 'stuck_answered', label: 'Stuck: you replied, waiting to hear back', score: 50 };
  }
  if (r.flag === 'question') return { code: 'question', label: r.note ? `❓ ${r.note}` : 'Asked a question', score: 92 };
  if (r.flag === 'not_received') return { code: 'not_received', label: 'Said they never got it, so it was re-sent', score: 86 };
  if (!open) return null;
  if (r.flag === 'cant_upload') return { code: 'cant_upload', label: r.note === SHOW_IN_CLASS ? r.note : 'Says it is done but cannot send it', score: 70 };
  if (r.user_id == null) return { code: 'not_linked', label: 'Cannot receive it: has not joined yet', score: overdue ? 95 : 75 };
  if (r.reachable === 0) return { code: 'unreachable', label: 'Cannot receive it: has blocked the bot', score: 90 };
  if (overdue) {
    // Fell due before they joined this section: that is what the "moved in" line is about, not an overdue task.
    if (isCatchUp(r.due_at, r.enrolled_at)) return null;
    if (r.status !== 'assigned') return { code: 'overdue', label: `Overdue (${STATUS_LABEL[r.status].toLowerCase()})`, score: 80 };
    return r.seen_at
      ? { code: 'overdue_silent', label: 'Overdue: saw it, never replied', score: 84 }
      : { code: 'overdue_unseen', label: 'Overdue: no sign they ever saw it', score: 82 };
  }
  if (r.status === 'assigned' && r.delivered_at && hoursLeft <= DUE_SOON_FOR_TRIAGE_HOURS) {
    return r.seen_at
      ? { code: 'seen_silent', label: 'Saw it, no reply, due soon', score: 60 }
      : { code: 'not_seen', label: 'No sign they saw it, due soon', score: 65 };
  }
  if (r.status === 'needs_revision') return { code: 'redo', label: 'Redo not sent yet', score: 40 };
  return null;
}

const NOTHING: Triage = {
  needsYou: [], toReview: [], noReply: [], notJoined: [], onTrack: 0, total: 0, recent: { handedIn: 0, stuck: 0, asked: 0 },
  students: { onTrack: [], noReply: [], notJoined: [] },
};

/** What a teacher sees on the home screen: the verdicts over the tasks they manage. */
export async function buildTriage(db: D1Database, p: Principal, now: Date = new Date()): Promise<Triage> {
  if (!p.teaching.length) return structuredClone(NOTHING);
  return triageOf(db, managedFilter(p), now);
}

/**
 * The same verdicts over any set of tasks, given as a condition on `assignments a`. A teacher's is the tasks
 * they manage; the coordinator's is every task of the school (or of one subject), so her lists and her numbers
 * are worked out by exactly the rules the teachers' are.
 */
export async function triageOf(db: D1Database, mine: { sql: string; params: unknown[] }, now: Date = new Date()): Promise<Triage> {
  const recent: Recent = { handedIn: 0, stuck: 0, asked: 0 };
  const rows = await many<Row>(
    db,
    `SELECT w.id AS work_id, w.status, w.flag, w.note, w.delivered_at, w.seen_at, w.submitted_at, w.blocked_at, w.flag_at,
            a.id AS assignment_id, a.title, a.due_at, s.id AS student_id, s.name AS student_name, s.user_id, u.reachable,
            c.name AS class_name, sc.timezone, en.started_at AS enrolled_at,
            CASE WHEN en.started_at > ? THEN (SELECT c2.name FROM enrolments e2 JOIN classes c2 ON c2.id = e2.class_id
                  WHERE e2.student_id = en.student_id AND e2.id < en.id AND e2.class_id <> en.class_id ORDER BY e2.id DESC LIMIT 1) END AS moved_from
       FROM work w
       JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published'
       JOIN students s ON s.id = w.student_id
       JOIN classes c ON c.id = a.class_id
       JOIN schools sc ON sc.id = a.school_id
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN enrolments en ON en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1
      WHERE ${mine.sql}
        AND w.status NOT IN ('cancelled','excused')
        AND (a.due_at > ? OR w.status IN ('submitted','blocked') OR w.flag IS NOT NULL
             -- what a student who has just moved in is catching up on, however long ago it fell due
             OR (w.status IN (${marks(OPEN_STATUSES.length)}) AND a.due_at <= en.started_at AND en.started_at > ?))`,
    nowIso(new Date(now.getTime() - POLICY.movedInDays * 24 * HOUR)),
    ...mine.params,
    nowIso(new Date(now.getTime() - 7 * 24 * HOUR)),
    ...OPEN_STATUSES,
    nowIso(new Date(now.getTime() - POLICY.movedInDays * 24 * HOUR)),
  );

  const people = new Map<number, TriagePerson>();
  const toReview: ReviewItem[] = [];
  const quiet = new Map<number, string>();
  const absent = new Map<number, string>();
  const fine = new Set<number>(); // has a task with nothing to chase
  const waiting = new Set<number>(); // a task due soon has not reached them yet
  const since = nowIso(new Date(now.getTime() - 24 * HOUR));
  const movers = new Map<number, Mover>();
  const refs = new Map<number, StudentRef>();
  for (const r of rows) {
    if (r.submitted_at && r.submitted_at >= since) recent.handedIn++;
    if (r.status === 'blocked' && r.blocked_at && r.blocked_at >= since) recent.stuck++;
    if (r.flag === 'question' && r.flag_at && r.flag_at >= since) recent.asked++;
    if (r.status === 'submitted') {
      toReview.push({ workId: r.work_id, assignmentId: r.assignment_id, studentId: r.student_id, name: r.student_name, className: r.class_name, title: r.title, submittedAt: r.submitted_at });
      continue;
    }
    // They have left this section: what they owed here was closed, and they are on none of its lists. (What they handed in is still to review, above.)
    if (!r.enrolled_at) continue;
    refs.set(r.student_id, { studentId: r.student_id, name: r.student_name, className: r.class_name });
    // Moved in from another section: what fell due before they came is theirs to catch up on, and is told as one line below.
    const catching = isOpen(r.status) && isCatchUp(r.due_at, r.enrolled_at);
    if (r.moved_from && r.enrolled_at) {
      const m = movers.get(r.student_id) ?? { studentId: r.student_id, name: r.student_name, className: r.class_name, from: r.moved_from, at: r.enrolled_at, open: 0 };
      if (catching) m.open++;
      movers.set(r.student_id, m);
    }
    const reason = reasonFor(r, now);
    if (!reason) {
      if (catching) continue;
      // Not urgent yet, but neither silence nor a message still on its way counts as on track.
      if (r.status !== 'assigned') fine.add(r.student_id);
      else if (r.delivered_at) quiet.set(r.student_id, r.student_name);
      else if (new Date(r.due_at).getTime() - now.getTime() <= DUE_SOON_FOR_TRIAGE_HOURS * HOUR) waiting.add(r.student_id);
      continue;
    }
    // In a new class this is most of the roll: one line, not a card each.
    if (reason.code === 'not_linked') {
      absent.set(r.student_id, r.student_name);
      continue;
    }
    let p = people.get(r.student_id);
    if (!p) people.set(r.student_id, (p = { studentId: r.student_id, name: r.student_name, className: r.class_name, score: 0, items: [] }));
    p.score = Math.max(p.score, reason.score);
    p.items.push({
      workId: r.work_id, assignmentId: r.assignment_id, title: r.title, due: formatWhen(r.due_at, r.timezone),
      code: reason.code, label: reason.label, note: r.note, score: reason.score,
      at: reason.code === 'stuck' ? r.blocked_at : ['question', 'not_received', 'cant_upload'].includes(reason.code) ? r.flag_at : null,
    });
  }
  addMovedIn(movers, people, now);
  // The first item is the one the briefing names, so the most urgent goes first.
  for (const person of people.values()) person.items.sort((a, b) => b.score - a.score);
  const needsYou = [...people.values()].sort((a, b) => b.score - a.score || b.items.length - a.items.length || a.name.localeCompare(b.name));
  // On track: someone with nothing left to chase on any task and nothing handed in that waits for a check.
  // Counted in students, and from the same set as the list behind it, so the number and the list cannot differ.
  const reviewing = new Set(toReview.map((r) => r.studentId));
  const onTrackIds = [...fine].filter((id) => !people.has(id) && !quiet.has(id) && !waiting.has(id) && !absent.has(id) && !reviewing.has(id));
  const onTrack = onTrackIds.length;
  toReview.sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));
  const noReply = [...quiet].filter(([id]) => !people.has(id)).map(([, name]) => name).sort();
  const notJoined = [...absent.values()].sort();
  const refsOf = (ids: Iterable<number>) => [...ids].map((id) => refs.get(id)).filter((x): x is StudentRef => !!x).sort((a, b) => a.name.localeCompare(b.name));
  return {
    needsYou, toReview, noReply, notJoined, onTrack, total: rows.length, recent,
    students: {
      onTrack: refsOf(onTrackIds),
      noReply: refsOf([...quiet.keys()].filter((id) => !people.has(id))),
      notJoined: refsOf(absent.keys()),
    },
  };
}

interface Mover { studentId: number; name: string; className: string; from: string; at: string; open: number }

/**
 * Students who have just moved into one of this teacher's sections come near the top of "Talk to": they are
 * new to the class, behind on what it has done, and nobody here has met them. It stays while they still have
 * earlier work open that this teacher gives, and for a couple of days anyway, then it goes by itself.
 * Worked out from the rows already read, so it costs no query of its own.
 */
function addMovedIn(movers: Map<number, Mover>, people: Map<number, TriagePerson>, now: Date) {
  for (const m of movers.values()) {
    const fresh = new Date(m.at).getTime() > now.getTime() - POLICY.movedInSettleDays * 86_400_000;
    if (!m.open && !fresh) continue;
    let person = people.get(m.studentId);
    if (!person) people.set(m.studentId, (person = { studentId: m.studentId, name: m.name, className: m.className, score: 0, items: [] }));
    person.score = Math.max(person.score, MOVED_IN_SCORE);
    person.items.push({
      workId: 0, assignmentId: 0, code: 'moved_in', score: MOVED_IN_SCORE, at: m.at, note: null, due: '',
      label: `Moved in from ${m.from}`,
      title: m.open ? `${m.open === 1 ? '1 earlier task' : `${m.open} earlier tasks`} to catch up` : 'new to the class, nothing earlier to catch up on',
    });
  }
}
