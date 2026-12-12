// Button taps. The id inside a button is treated as untrusted: each action re-checks that
// this person is allowed to act on it.

import { deny, ownsStudent, requireCoverRequestFor, requireOwnWork, requireTeacherAssignment, requireTeacherWork, teaches } from '../domain/access';
import { acceptCover, declineCover } from '../domain/covers';
import { getAssignment } from '../domain/assignments';
import { clearTray } from '../domain/attachments';
import { acknowledge, getWork, raiseFlag, receivedInClass, reportBlocked, reportProgress } from '../domain/work';
import { SHOW_IN_CLASS } from '../domain/status';
import { run } from '../lib/db';
import { formatWhen, type DeadlineSpec } from '../lib/time';
import { clearState, say, setState, takeState, type Ctx } from './context';
import { sendFile } from './api';
import { openApp } from '../messaging/render';
import { remindRun } from './demo';
import { confirmLink, declineLink, switchTo } from './onboarding';
import { resumePending } from './student';
import * as teacher from './teacher';

/** Nothing is left for the student to say about work in these states. */
const CLOSED = ['completed', 'cancelled', 'excused', 'submitted'];

/** "12,13" from a button. They are only ids: each is checked before anything is done with it. */
const idsOf = (s?: string) => (s ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 4);

export async function handleCallback(ctx: Ctx, data: string): Promise<unknown> {
  const [action, a, b] = data.split(':');
  const id = Number(a);
  const me = ctx.p.user.id;

  switch (action) {
    // ---- anyone ----
    case 'link': return confirmLink(ctx, a);
    case 'nolink': return declineLink(ctx, a);
    case 'sw': return switchTo(ctx, a);
    case 'nvm':
      await clearState(ctx);
      return say(ctx, 'OK, nothing changed.');

    // ---- student actions on their own work ----
    case 'ack': {
      const w = await requireOwnWork(ctx.db, ctx.p, id);
      if (CLOSED.includes(w.status)) return say(ctx, 'This one is already submitted or closed.');
      const ok = await acknowledge(ctx.db, id, me);
      return say(ctx, ok ? '👍 Noted.' : 'Already noted 👍');
    }
    case 'work': {
      await requireOwnWork(ctx.db, ctx.p, id);
      const ok = await reportProgress(ctx.db, id, me);
      return say(ctx, ok ? 'Good going ✍️' : 'This one is already submitted or closed.');
    }
    case 'stuck': {
      const w = await requireOwnWork(ctx.db, ctx.p, id);
      const ok = await reportBlocked(ctx.db, id, me, null);
      if (!ok) return say(ctx, 'This one is already submitted or closed.');
      await setState(ctx, 'blocked_note', { workId: id, studentId: w.student_id });
      return say(ctx, "I've told your teacher. What part is confusing? Type it here.");
    }
    case 'inclass': {
      const w = await requireOwnWork(ctx.db, ctx.p, id);
      if (CLOSED.includes(w.status)) return say(ctx, 'This one is already submitted or closed.');
      await raiseFlag(ctx.db, id, 'cant_upload', SHOW_IN_CLASS, me);
      return say(ctx, 'OK — bring it to class. Your teacher knows.');
    }
    case 'pick':
    case 'as': {
      // The pending message remembers which student sent it.
      const peek = await ctx.db.prepare(`SELECT data FROM chat_state WHERE user_id = ? AND state = 'pending'`).bind(me).first<{ data: string }>();
      const studentId = peek ? (JSON.parse(peek.data).studentId as number) : null;
      const student = ctx.p.students.find((s) => s.studentId === studentId);
      if (!student) return say(ctx, 'That was a while ago. Send it again please.');
      if (action === 'pick') {
        const w = await requireOwnWork(ctx.db, ctx.p, id);
        if (!ownsStudent(ctx.p, w.student_id) || w.student_id !== student.studentId) return deny(ctx.db, ctx.p, `work ${id}`);
        return resumePending(ctx, student, { workId: id });
      }
      if (!['progress', 'blocked', 'answer', 'question'].includes(a)) return;
      return resumePending(ctx, student, { intent: a as 'progress' | 'blocked' | 'answer' | 'question' });
    }

    // ---- teacher actions ----
    case 'pub': return teacher.publish(ctx, id);
    case 'disc': {
      await requireTeacherAssignment(ctx.db, ctx.p, id);
      const n = await run(ctx.db, `UPDATE assignments SET status = 'cancelled' WHERE id = ? AND status = 'draft'`, id);
      return say(ctx, n ? 'Discarded. Nothing was sent.' : 'That draft is no longer open.');
    }
    case 'plus': return teacher.moveDraft(ctx, id, b === '7' ? 7 : 1);
    // Drafts for both sections of a teacher who takes the subject in each: the ids come as 12,13.
    case 'pubs': return teacher.publishSet(ctx, idsOf(a));
    case 'pluss': return teacher.moveSet(ctx, idsOf(a), b === '7' ? 7 : 1);
    case 'discs': return teacher.discardSet(ctx, idsOf(a));
    case 'secs': return teacher.splitSet(ctx, idsOf(a), Number(b));
    // Files for a draft (or both drafts of a set): the ids are checked in each of these.
    case 'addfile': return teacher.askForFile(ctx, idsOf(a));
    case 'nofile': return teacher.dropFiles(ctx, idsOf(a));
    case 'due': {
      const pending = await takeState(ctx, 'need_due');
      if (!pending) return say(ctx, 'That was a while ago. Send the task again please.');
      const deadline = { type: 'relative', days: [1, 2, 7].includes(id) ? id : 1 } as DeadlineSpec;
      return teacher.createFromIntent(ctx, { ...pending.intent, deadline }, pending.original, pending.key, pending.classId);
    }
    case 'who': return teacher.pickStudent(ctx, id, Number(b));
    case 'sec': return teacher.switchSection(ctx, id, Number(b));
    case 'cls': {
      // 0 is "Both": createFromIntent allows it only to a teacher of one subject in both sections.
      if (id && !teaches(ctx.p, id)) return deny(ctx.db, ctx.p, `class ${id}`);
      const pending = await takeState(ctx, 'pick_class');
      if (!pending) return say(ctx, 'That was a while ago. Send the task again please.');
      return teacher.createFromIntent(ctx, pending.intent, pending.original, pending.key, id);
    }
    case 'chg': {
      await requireTeacherAssignment(ctx.db, ctx.p, id);
      const pending = await takeState(ctx, 'pick_change');
      if (!pending) return say(ctx, 'That was a while ago. Send the change again please.');
      return teacher.proposeChange(ctx, pending.intent, id);
    }
    case 'apply': return teacher.applyChange(ctx, a);
    case 'week': return teacher.aWeekLater(ctx, a);
    case 'cxl': return teacher.cancel(ctx, id);
    case 'fbk': {
      const w = await requireTeacherWork(ctx.db, ctx.p, id);
      await clearTray(ctx.db, me);
      await setState(ctx, 'feedback', { workId: id });
      const full = (await getWork(ctx.db, w.id))!;
      const last = await ctx.db.prepare(
        `SELECT s.kind, s.text, s.file_id, s.created_at, st.name FROM submissions s JOIN work wk ON wk.id = s.work_id JOIN students st ON st.id = wk.student_id
          WHERE s.work_id = ? ORDER BY s.id DESC LIMIT 1`,
      ).bind(id).first<{ kind: string; text: string | null; file_id: string | null; created_at: string; name: string }>();
      let preview = '';
      if (last) {
        const when = formatWhen(last.created_at, ctx.p.teaching[0].timezone);
        let what = last.kind === 'text' ? `“${(last.text ?? '').slice(0, 300)}”` : `a ${last.kind}`;
        if (last.file_id && (last.kind === 'photo' || last.kind === 'document' || last.kind === 'voice')) {
          const shown = await sendFile(ctx.env, ctx.chatId, last.kind, last.file_id, `${last.name} · ${full.title}`).then(() => true, () => false);
          what += shown ? ' (above)' : ' (open the app to see it)';
        }
        preview = `${last.name} sent ${what} · ${when}\n\n`;
      }
      return say(ctx, `${preview}Type your feedback for "${full.title}". You can send a photo or file with it, or instead of words.`, [openApp(ctx.publicUrl, 'Open in app'), [{ text: '✖ Cancel', data: 'nvm' }]]);
    }
    case 'fd': return teacher.feedbackDecision(ctx, a === 'needs_revision' ? 'needs_revision' : 'completed');
    case 'reply': {
      await requireTeacherWork(ctx.db, ctx.p, id);
      await clearTray(ctx.db, me);
      await setState(ctx, 'reply', { workId: id });
      return say(ctx, 'Type your reply, or send a photo or file (words are optional). I will pass it to the student.', [[{ text: '✖ Cancel', data: 'nvm' }]]);
    }
    case 'recv': {
      await requireTeacherWork(ctx.db, ctx.p, id);
      const ok = await receivedInClass(ctx.db, id, me);
      return say(ctx, ok ? '✅ Marked as received in class.' : 'Already closed.');
    }
    // A coordinator's request to take over a subject: nothing is the teacher's until they accept, and
    // either answer is theirs alone (the request has to have been put to this account).
    case 'cvy':
    case 'cvn': {
      const r = await requireCoverRequestFor(ctx.db, ctx.p, id);
      const className = (await ctx.db.prepare('SELECT name FROM classes WHERE id = ?').bind(r.class_id).first<{ name: string }>())?.name ?? 'that section';
      const result = action === 'cvy' ? await acceptCover(ctx.db, r) : await declineCover(ctx.db, r);
      if (result === 'closed') return say(ctx, 'That request has already been answered.');
      if (result === 'not_needed') return say(ctx, `That is no longer needed: ${r.subject} in ${className} has a teacher now.`);
      return say(ctx, action === 'cvy'
        ? `✅ Done. You now teach ${r.subject} for ${className}. Its tasks and alerts are yours, and its students have been told.`
        : `OK. I've told the coordinator you can't take ${r.subject} for ${className}. Nothing has changed.`);
    }
    case 'rem': return remindRun(ctx, id);
    default:
      return say(ctx, 'That button is no longer supported.');
  }
}
