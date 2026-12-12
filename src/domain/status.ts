// The state model for one student's copy of one assignment ("work").
// To add a status: add it here, give it a label, and say which actions reach it.

import { POLICY } from '../policy';

export const WORK_STATUSES = [
  'assigned', // sent or waiting to be sent; the student has not responded
  'acknowledged', // tapped "Got it" or replied
  'in_progress',
  'blocked',
  'submitted', // waiting for the teacher
  'needs_revision',
  'completed',
  'cancelled', // the assignment was cancelled
  'excused', // the student left the class before finishing
] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export const STATUS_LABEL: Record<WorkStatus, string> = {
  assigned: 'No reply yet',
  acknowledged: 'Seen',
  in_progress: 'Working',
  blocked: 'Stuck',
  submitted: 'To review',
  needs_revision: 'Redo',
  completed: 'Done',
  cancelled: 'Cancelled',
  excused: 'Excused',
};

/** The note left by the "I'll show it in class" button: a choice, not a failure to send. */
export const SHOW_IN_CLASS = 'Will show it in class';

/** What a flag means while the status has not moved: the student did say something. */
const FLAG_LABEL: Record<string, string> = { question: 'Asked a question', cant_upload: 'Cannot send it', not_received: 'Asked to resend' };
export const statusText = (status: WorkStatus, flag: string | null, note: string | null = null) =>
  (status === 'assigned' && flag && (note === SHOW_IN_CLASS ? note : FLAG_LABEL[flag])) || STATUS_LABEL[status];
/** The same states in the student's own words. */
export const studentStatusText = (status: WorkStatus) => (status === 'assigned' ? 'New' : status === 'submitted' ? 'Sent' : STATUS_LABEL[status]);

/** The student still owes work. "Overdue" is derived from this plus the due time, never stored. */
export const OPEN_STATUSES: readonly WorkStatus[] = ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'];

export type Action = 'acknowledge' | 'progress' | 'block' | 'submit' | 'request_revision' | 'complete' | 'excuse' | 'restore';

export const TRANSITIONS: Record<Action, { from: readonly WorkStatus[]; to: WorkStatus }> = {
  acknowledge: { from: ['assigned'], to: 'acknowledged' },
  progress: { from: ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'], to: 'in_progress' },
  block: { from: ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'], to: 'blocked' },
  submit: { from: [...OPEN_STATUSES, 'submitted'], to: 'submitted' },
  request_revision: { from: ['submitted', 'completed'], to: 'needs_revision' },
  complete: { from: [...OPEN_STATUSES, 'submitted'], to: 'completed' },
  // The student left the class, was made inactive or was transferred: work still owed is no longer owed.
  excuse: { from: OPEN_STATUSES, to: 'excused' },
  // Back in the class while it is still open: the work is theirs again, from the start.
  restore: { from: ['excused'], to: 'assigned' },
};

export const isOpen = (s: string): boolean => (OPEN_STATUSES as readonly string[]).includes(s);

/** When the student's copy of a teacher's feedback leaves the app: this long after the work was marked complete. */
export const feedbackUntil = (completedAt: string): string => new Date(new Date(completedAt).getTime() + POLICY.feedbackVisibleDays * 86_400_000).toISOString();

/**
 * Whether the student still sees the teacher's feedback on this work. Work that is not complete keeps its feedback
 * (a redo is a to-do); work that is complete keeps it for a week, and then it is only a line in the log. The
 * teachers' own record never loses it.
 */
export const feedbackShown = (status: string, completedAt: string, now: Date = new Date()): boolean =>
  status !== 'completed' || new Date(feedbackUntil(completedAt)).getTime() > now.getTime();

export const isOverdue = (status: string, dueAt: string, now: Date = new Date()): boolean =>
  isOpen(status) && new Date(dueAt).getTime() < now.getTime();
