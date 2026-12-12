// All system-initiated message wording. Messages are rendered when they are SENT, not
// when they are queued, so one held overnight can never carry a stale due date, and one
// for a cancelled or finished task is dropped.

import { formatDay, formatWhen } from '../lib/time';
import { isOpen, SHOW_IN_CLASS } from '../domain/status';
import type { Button } from '../telegram/api';

export type OutboxKind =
  | 'assignment' | 'change' | 'cancel' | 'reminder' | 'feedback'
  | 'teacher_alert' | 'teacher_note' | 'digest' | 'vacancy' | 'file'
  | 'cover_request' | 'cover_reply' | 'cover_start' | 'cover_end' | 'student_moved' | 'catch_up'
  | 'cover_nudge' | 'cover_stale' | 'back_due' | 'cover_over';

export interface RenderContext {
  kind: OutboxKind;
  payload: Record<string, any>;
  tz: string;
  publicUrl: string | null;
  studentName: string | null;
  className: string | null;
  workId: number | null;
  workStatus: string | null;
  assignmentStatus: string | null;
  title: string | null;
  subject: string | null;
  instructions: string | null;
  dueAt: string | null;
  teacherName: string | null;
}

/** `file` means "send this Telegram file with the text as its caption" instead of a message. */
export interface Rendered { text: string; buttons?: Button[][]; file?: { kind: 'photo' | 'document'; fileId: string } }

/**
 * "until Anita is back or Rahul joins", from whoever is known to be away and whoever is coming; with a last day,
 * "until Fri 18 Dec, or sooner if Anita is back".
 */
export const untilLine = (p: Record<string, any>) => {
  const who = [p.absent && `${p.absent} is back`, p.incoming && `${p.incoming} joins`].filter(Boolean).join(' or ') || 'a teacher joins';
  return p.until ? `${formatDay(p.until)}, or sooner if ${who}` : who;
};

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const attached = (n: number) => `📎 ${n > 1 ? `${n} files are` : 'A file is'} attached below.`;

export const openApp = (publicUrl: string | null, label = 'Open app'): Button[] =>
  publicUrl ? [{ text: label, webApp: publicUrl }] : [];

export function studentButtons(workId: number, publicUrl: string | null, status = 'assigned'): Button[][] {
  const first: Button[] =
    status === 'assigned'
      ? [{ text: 'Got it ✅', data: `ack:${workId}` }, { text: "I'm stuck 🙋", data: `stuck:${workId}` }]
      : [{ text: 'Working on it ✍️', data: `work:${workId}` }, { text: "I'm stuck 🙋", data: `stuck:${workId}` }];
  return [first, [{ text: "I'll show it in class 📒", data: `inclass:${workId}` }], openApp(publicUrl)];
}

export function render(c: RenderContext): Rendered | null {
  const who = c.studentName?.split(' ')[0] ?? '';
  const due = c.dueAt ? formatWhen(c.dueAt, c.tz) : '';
  const subject = c.subject ? `${c.subject} ` : '';

  switch (c.kind) {
    case 'assignment': {
      if (c.assignmentStatus !== 'published' || !c.workStatus || !isOpen(c.workStatus)) return null;
      return {
        text: `📘 ${who}, new ${subject}homework\n\n${c.title}\n${c.instructions}\n\n⏰ Due ${due}\n\nTo submit, send a photo, file, voice note or your typed answer here.`,
        buttons: studentButtons(c.workId!, c.publicUrl, c.workStatus),
      };
    }
    case 'change': {
      if (c.assignmentStatus !== 'published') return null;
      const lines: string[] = [];
      if (c.payload.oldDue) lines.push(`Due date: ${formatWhen(c.payload.oldDue, c.tz)} → ${due}`);
      if (c.payload.instructionsChanged) lines.push(`New instructions:\n${c.instructions}`);
      if (c.payload.titleChanged) lines.push(`New name: ${c.title}`);
      return {
        text: `✏️ ${who}, a change to ${subject}homework "${c.title}"\n\n${lines.join('\n\n')}${c.payload.oldDue ? '' : `\n\n⏰ Due ${due}`}`,
        buttons: studentButtons(c.workId!, c.publicUrl, c.workStatus ?? 'assigned'),
      };
    }
    case 'cancel':
      return { text: `❌ ${who}, the ${subject}homework "${c.title}" is cancelled. You do not need to submit it.` };

    case 'reminder': {
      if (c.assignmentStatus !== 'published' || !c.workStatus || !isOpen(c.workStatus)) return null;
      if (c.payload.reminderKind === 'blocked_checkin' && c.workStatus !== 'blocked') return null;
      const line = String(c.payload.text ?? '').replace('{name}', who);
      const asOf = c.payload.asOf ? Date.parse(c.payload.asOf) : Date.now();
      const dueLine = c.dueAt && new Date(c.dueAt).getTime() < asOf ? `Was due ${due}` : `Due ${due}`;
      const buttons =
        c.workStatus === 'blocked'
          ? [[{ text: 'Add what is confusing', data: `stuck:${c.workId}` }, { text: "I've got it now", data: `work:${c.workId}` }], openApp(c.publicUrl)]
          : studentButtons(c.workId!, c.publicUrl, c.workStatus);
      return { text: `🔔 ${line}\n\n${subject}${c.title}\n⏰ ${dueLine}`, buttons };
    }
    case 'feedback': {
      const verdict = c.payload.decision === 'needs_revision' ? '🔁 Please redo and send it again.' : '✅ Marked complete.';
      const said = String(c.payload.text ?? '') || (c.payload.files ? attached(c.payload.files) : '');
      return {
        text: `💬 ${who}, feedback on "${c.title}" from ${c.teacherName ?? 'your teacher'}:\n\n${said ? `${said}\n\n` : ''}${verdict}`,
        buttons: [openApp(c.publicUrl, 'See in app')],
      };
    }
    case 'teacher_note': {
      const said = String(c.payload.text ?? '') || (c.payload.files ? attached(c.payload.files) : '');
      return {
        text: `✉️ ${who}, a message from ${c.teacherName ?? 'your teacher'} about "${c.title}":\n\n${said}`,
        buttons: c.workStatus && isOpen(c.workStatus) ? [[{ text: 'Working on it ✍️', data: `work:${c.workId}` }, { text: 'Still stuck 🙋', data: `stuck:${c.workId}` }]] : undefined,
      };
    }

    // A file the teacher attached: it follows the message it belongs to, and is dropped with it.
    case 'file': {
      const task = c.payload.purpose === 'task';
      if (task && (c.assignmentStatus !== 'published' || !c.workStatus || !isOpen(c.workStatus))) return null;
      const from = task ? `${subject}${c.title}` : `From ${c.teacherName ?? 'your teacher'}`;
      return {
        text: `📎 ${from}${c.payload.name ? ` · ${c.payload.name}` : ''}`,
        file: { kind: c.payload.kind === 'photo' ? 'photo' : 'document', fileId: String(c.payload.fileId) },
      };
    }

    case 'teacher_alert': {
      const name = `${c.studentName} (${c.className})`;
      const inClass = c.payload.reason === 'cant_upload' && c.payload.note === SHOW_IN_CLASS;
      const quote = c.payload.note && !inClass ? `\n“${c.payload.note}”` : '';
      const heads: Record<string, string> = {
        blocked: `🙋 ${name} is stuck on "${c.title}"`,
        still_blocked: `⏳ ${name} is still stuck on "${c.title}" and has not had a reply`,
        question: `❓ ${name} asked about "${c.title}"`,
        submission: `📥 ${name} submitted "${c.title}". Further submissions for this task wait in the app until you review.`,
        cant_upload: inClass ? `📒 ${name} will show "${c.title}" in class` : `📵 ${name} says "${c.title}" is done but cannot send it`,
        not_me: `⚠️ Someone opened the invite for ${c.studentName} and said "that's not me". Check who you gave the code to.`,
      };
      const reason = String(c.payload.reason);
      const buttons: Button[][] = [];
      if (c.workId && ['blocked', 'still_blocked', 'question'].includes(reason)) buttons.push([{ text: 'Reply to student', data: `reply:${c.workId}` }]);
      if (c.workId && reason === 'submission') buttons.push([{ text: 'Give feedback', data: `fbk:${c.workId}` }]);
      if (c.workId && reason === 'cant_upload') buttons.push([{ text: 'Received in class ✅', data: `recv:${c.workId}` }]);
      buttons.push(openApp(c.publicUrl));
      return { text: `${heads[reason] ?? name}${quote}`, buttons };
    }
    case 'digest':
      return { text: String(c.payload.text), buttons: [openApp(c.publicUrl, "Open today's list")] };

    // To the coordinator, with no student's name or words in it: a subject has no teacher, so what
    // its students say is waiting for her to ask a teacher from another section (who has to accept), or to add one.
    case 'vacancy': {
      const where = `${c.payload.subject ? `${c.payload.subject} in ` : ''}${c.payload.className ?? 'a class'}`;
      return {
        text: `⚠️ Nobody teaches ${where} right now. Alerts from its students are waiting.\n\nAsk a ${c.payload.subject ?? 'teacher'} teacher from another section to cover it (they have to accept first), or add a new teacher, under People in the app.`,
        buttons: c.publicUrl ? [[{ text: 'Open People', webApp: `${c.publicUrl.replace(/\/+$/, '')}/?people=1` }]] : undefined,
      };
    }

    // To a teacher the coordinator asks to take a subject over. Nothing is theirs until they accept.
    case 'cover_request': {
      const p = c.payload;
      const away = p.absent ? ` while ${p.absent} is away` : '';
      return {
        text: `🙋 Can you cover ${p.subject} for ${p.className}?\n\n${p.by ?? 'The coordinator'} asks you${p.cover ? ` (${p.cover})` : ''} to take over ${p.subject} for ${p.className}${away}, until ${untilLine(p)}.\n\nIt means ${count(p.tasks ?? 0, 'open task')} and ${count(p.students ?? 0, 'student')}. Nothing is yours until you accept, and the students are told when you do.`,
        buttons: [[{ text: '✅ Accept and take over', data: `cvy:${p.requestId}` }, { text: "✋ I can't", data: `cvn:${p.requestId}` }], openApp(c.publicUrl)],
      };
    }
    // To the coordinator, once the teacher has answered.
    case 'cover_reply': {
      const p = c.payload;
      return p.accepted
        ? { text: `✅ ${p.cover} accepted ${p.subject} for ${p.className}. Its tasks and alerts are theirs now, and ${count(p.told ?? 0, 'student')} ${p.told === 1 ? 'has' : 'have'} been told.` }
        : {
          text: `✋ ${p.cover} can't take ${p.subject} for ${p.className}. Nothing has moved. Ask someone else, or add a teacher, under People in the app.`,
          buttons: c.publicUrl ? [[{ text: 'Open People', webApp: `${c.publicUrl.replace(/\/+$/, '')}/?people=1` }]] : undefined,
        };
    }
    // To the teacher who was asked a day ago and has not answered. The same two buttons, so it can be answered from here.
    case 'cover_nudge': {
      const p = c.payload;
      return {
        text: `⏰ Still waiting for your answer: can you cover ${p.subject} for ${p.className}?\n\n${p.by ?? 'The coordinator'} asked you on ${formatWhen(p.askedAt, c.tz)}${p.until ? `, until ${formatDay(p.until)}` : ''}. Its students' questions have nobody to go to until someone takes it. Nothing is yours until you accept.`,
        buttons: [[{ text: '✅ Accept and take over', data: `cvy:${p.requestId}` }, { text: "✋ I can't", data: `cvn:${p.requestId}` }], openApp(c.publicUrl)],
      };
    }
    // To the coordinator who asked, two days on: so that she can ask someone else.
    case 'cover_stale': {
      const p = c.payload;
      return {
        text: `⏳ ${p.cover} has not answered yet. You asked on ${formatWhen(p.askedAt, c.tz)} for ${p.subject} in ${p.className} to be covered. Nothing has moved, and what its students say is still waiting.\n\nAsk someone else, or add a teacher, under People in the app.`,
        buttons: c.publicUrl ? [[{ text: 'Open People', webApp: `${c.publicUrl.replace(/\/+$/, '')}/?people=1` }]] : undefined,
      };
    }
    // To the coordinator when a cover reaches its last day: nobody has the subject in that section again.
    case 'cover_over': {
      const p = c.payload;
      return {
        text: `📅 ${p.name}'s cover of ${p.subject} in ${p.className} ended, as planned (its last day was ${formatDay(p.until)}).\n\nNobody teaches ${p.subject} there now, so what its students say will wait. Ask another teacher to cover it, or add one, under People in the app.`,
        buttons: c.publicUrl ? [[{ text: 'Open People', webApp: `${c.publicUrl.replace(/\/+$/, '')}/?people=1` }]] : undefined,
      };
    }
    // To the coordinator on the day a teacher who was made inactive is expected back. Nothing is changed for her.
    case 'back_due': {
      const p = c.payload;
      const where = (p.sections as string[] | undefined)?.join(', ');
      return {
        text: `📅 ${p.name} is expected back${p.backOn === p.today ? ' today' : ` on ${formatDay(p.backOn)}`}.${where ? `\n\nTheir sections: ${where}.` : ''}\n\nThey stay inactive until you make them active again, under People in the app.`,
        buttons: c.publicUrl ? [[{ text: 'Open People', webApp: `${c.publicUrl.replace(/\/+$/, '')}/?people=1` }]] : undefined,
      };
    }
    // To the students of the section whose subject has a new teacher for now.
    case 'cover_start': {
      const p = c.payload;
      return {
        text: `📣 ${who}, a change for ${p.subject} in ${p.className}\n\n${p.absent ? `${p.absent} is away` : `Your ${p.subject} teacher is not available`}, so ${p.cover} will take ${p.subject} for now, until ${untilLine(p)}.\n\nYour ${p.subject} homework stays exactly as it is. Keep sending your answers and questions here as usual.`,
        buttons: [openApp(c.publicUrl)],
      };
    }
    case 'cover_end': {
      const p = c.payload;
      const line = p.how === 'returned' ? `${p.name} is back and teaches ${p.subject} again. ${p.cover}'s cover is over.`
        : p.how === 'joined' ? `${p.name} has joined as your new ${p.subject} teacher. ${p.cover}'s cover is over.`
        : p.how === 'dated' ? `${p.cover}'s cover for ${p.subject} in ${p.className} has come to its planned end. Your school will tell you who takes it next.`
        : `${p.cover} no longer covers ${p.subject} for ${p.className}. Your school will tell you who takes it next.`;
      return { text: `📣 ${who}, ${p.subject} in ${p.className}\n\n${line}\n\nYour ${p.subject} homework stays as it is.` };
    }

    // To a student who moved section: the new section's earlier tasks, put on their list, in one message.
    case 'catch_up': {
      const p = c.payload;
      const items: { subject: string | null; title: string; dueAt: string }[] = p.items ?? [];
      const list = items.map((i) => `• ${i.subject ? `${i.subject}: ` : ''}${i.title} (was due ${formatWhen(i.dueAt, c.tz)})`).join('\n');
      const more = p.late > items.length ? `\n…and ${p.late - items.length} more in the app.` : '';
      const parts = [
        p.late ? `Your teachers put ${count(p.late, 'earlier task')} on your list so you can catch up:\n${list}${more}` : null,
        p.skipped ? `I left out ${count(p.skipped, 'task')} that ${p.skipped === 1 ? 'looks' : 'look'} like work you already did in ${p.from}.` : null,
      ].filter(Boolean).join('\n\n');
      const close = p.late
        ? 'These were set before you came, so none of them is late. Your teachers know you are new and will help you plan what to do first.'
        : 'Your teachers know you are new and will help you settle in.';
      return { text: `👋 ${who}, welcome ${p.back ? 'back to' : 'to'} ${p.to}!\n\n${parts}\n\n${close}`, buttons: [openApp(c.publicUrl)] };
    }

    // To every teacher of both sections when a student moves. Counts and titles only, no words of the student's.
    case 'student_moved': {
      const p = c.payload;
      const who = `${p.teacher ?? 'you'}${p.subjects?.length ? ` · ${p.subjects.join(', ')}` : ''}`;
      if (p.why === 'transferred') {
        return { text: `📤 ${p.student} has been given a transfer certificate and has left ${p.from}. (For ${who})\n\nTheir unfinished work is closed. What they handed in stays on record.` };
      }
      if (p.why === 'inactive') {
        return { text: `⏸️ ${p.student} is not active in ${p.from} for now. (For ${who})\n\nTheir unfinished work is closed, and comes back if they do.` };
      }
      if (p.back) {
        return {
          text: [
            `📥 ${p.student} is back in ${p.to}. (For ${who})`,
            p.added ? `${count(p.added, 'earlier task')} ${p.added === 1 ? 'is' : 'are'} on their list to catch up${p.late ? `, ${p.late} already past due` : ''}.` : 'No earlier task was added to their list.',
            p.skipped ? `${count(p.skipped, 'task')} left out, because ${p.skipped === 1 ? 'it looks' : 'they look'} like work they already did. If ${p.skipped === 1 ? 'it' : 'one'} should be done again, set it as a new task.` : null,
            'Please check in with them and help them get on track.',
          ].filter(Boolean).join('\n\n'),
          buttons: [openApp(c.publicUrl, 'Open Talk to list')],
        };
      }
      if (!p.joins) {
        return { text: `📤 ${p.student} has moved from ${p.from} to ${p.to}. (For ${who})\n\nTheir unfinished ${p.from} work is closed.${p.finished ? ` What they handed in (${count(p.finished, 'task')}) stays on record.` : ''}` };
      }
      const lines = [
        `📥 ${p.student} has joined ${p.to} from ${p.from}. (For ${who})`,
        p.finished ? `In ${p.from} they had finished ${count(p.finished, 'task')} in your subject.` : null,
        p.added ? `${count(p.added, 'earlier task')} ${p.added === 1 ? 'is' : 'are'} on their list to catch up${p.late ? `, ${p.late} already past due` : ''}.` : 'No earlier task was added to their list.',
        p.skipped ? `${count(p.skipped, 'task')} left out, because ${p.skipped === 1 ? 'it looks' : 'they look'} like work they already did. If ${p.skipped === 1 ? 'it' : 'one'} should be done again, set it as a new task.` : null,
        p.leaves ? 'You teach both sections, so you know them already.' : null,
        'Please check in with them and help them get on track. They are near the top of your Talk to list for now.',
      ].filter(Boolean);
      return { text: lines.join('\n\n'), buttons: [openApp(c.publicUrl, 'Open Talk to list')] };
    }
  }
}
