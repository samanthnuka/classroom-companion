// Linking a Telegram account to a school identity with a single-use invite code.

import { many, one, run } from '../lib/db';
import { record } from '../lib/log';
import { isStaff, loadPrincipal, persona } from '../domain/access';
import { dashboardLink } from '../api/session';
import { alreadyLinkedBy, findInvite, redeemInvite, teacherSections, tooManyBadCodes } from '../domain/onboarding';
import { enqueue } from '../messaging/outbox';
import { openApp } from '../messaging/render';
import type { Button } from './api';
import { say, type Ctx } from './context';
import { teacherExample } from './teacher';

const BAD_CODE = "That code didn't work. It may be mistyped, already used or expired. Ask your teacher for a new one.";
const ALREADY_LINKED = "You're already linked ✅ You don't need to use that code again.";

export const NOT_LINKED =
  "Hi! I'm Classroom Companion. I don't know who you are yet.\n\nSend the invite code your school gave you (it looks like CC-XXXX-XXXX).";

export async function handleCode(ctx: Ctx, code: string) {
  // Their own link tapped again is not a wrong code: say so, and do not count it against them.
  if (await alreadyLinkedBy(ctx.db, code, ctx.p.user.id)) return say(ctx, ALREADY_LINKED, [openApp(ctx.publicUrl)]);
  if (await tooManyBadCodes(ctx.db, ctx.p.user.id)) return say(ctx, 'Too many wrong codes. Please wait an hour and ask your teacher to check the code.');
  const invite = await findInvite(ctx.db, code);
  if (!invite) {
    await record(ctx.db, { type: 'invite_failed', actorUserId: ctx.p.user.id });
    return say(ctx, BAD_CODE);
  }
  // Confirm before linking: this is what catches a code handed to the wrong child.
  const classes = invite.kind === 'teacher'
    ? [invite.class_name, ...(await teacherSections(ctx.db, invite)).map((o) => o.className)].filter((n): n is string => !!n).sort().join(' and ')
    : invite.class_name;
  const who =
    invite.kind === 'student' ? `${invite.display_name}, class ${invite.class_name} at ${invite.school_name}`
    : invite.kind === 'teacher' ? `${invite.display_name}, teacher of ${classes}${invite.subject ? ` (${invite.subject})` : ''} at ${invite.school_name}`
    : `${invite.display_name}, coordinator of ${invite.school_name}`;
  return say(ctx, `You are joining as:\n${who}\n\nIs that you?`, [[
    { text: "Yes, that's me", data: `link:${code}` },
    { text: 'No', data: `nolink:${code}` },
  ]]);
}

export async function confirmLink(ctx: Ctx, code: string) {
  const r = await redeemInvite(ctx.db, code, ctx.p.user.id);
  if (!r.ok) {
    if (r.reason === 'already_linked') return say(ctx, 'This student is already linked to another phone. Ask your teacher to reset the link.');
    // The second tap of a double-tapped "Yes": the first one linked them.
    if (await alreadyLinkedBy(ctx.db, code, ctx.p.user.id)) return say(ctx, ALREADY_LINKED, [openApp(ctx.publicUrl)]);
    return say(ctx, BAD_CODE);
  }
  const { invite, sections } = r;
  const name = invite.display_name.split(' ')[0];
  // Linking moves the chat to the new role. If there was another one, say so, or the next
  // message is read as the wrong person's.
  const staffNow = isStaff(ctx.p) || invite.kind !== 'student';
  const childrenNow = new Set([...ctx.p.students.map((s) => s.studentId), ...(invite.student_id ? [invite.student_id] : [])]).size;
  const moved = Number(staffNow) + childrenNow < 2 ? ''
    : `\n\nYou have more than one role here. This chat is now ${invite.kind === 'student' ? `${name}'s` : 'in teacher / coordinator mode'}. Send /switch to change.`;
  if (invite.kind === 'student') {
    return say(
      ctx,
      `Welcome, ${name} 👋\nI'll send your ${invite.class_name} homework here. Just reply in your own words — progress, "I'm stuck", photos or voice notes.${moved}`,
      [openApp(ctx.publicUrl, 'My work')],
    );
  }
  if (invite.kind === 'teacher') {
    return say(ctx, `Welcome, ${invite.display_name} 👋 You can now assign work to ${sections.length ? [...sections].sort().join(' and ') : invite.class_name}. Just type it, for example:\n${teacherExample(invite.class_name ?? undefined)}${moved}`, [openApp(ctx.publicUrl)]);
  }
  return say(ctx, `Welcome, ${invite.display_name} 👋 Send /today to see how each class is doing, or open the app to add classes, teachers and students.${moved}`, [openApp(ctx.publicUrl)]);
}

export async function declineLink(ctx: Ctx, code: string) {
  const invite = await findInvite(ctx.db, code);
  if (invite?.kind === 'student') {
    const teachers = await many<{ user_id: number }>(ctx.db, `SELECT DISTINCT user_id FROM staff WHERE class_id = ? AND role = 'teacher'`, invite.class_id);
    for (const t of teachers) {
      await enqueue(ctx.db, {
        schoolId: invite.school_id, kind: 'teacher_alert', userId: t.user_id, studentId: invite.student_id,
        payload: { reason: 'not_me' }, dedupeKey: `notme:${code}:${t.user_id}`,
      });
    }
  }
  await record(ctx.db, { type: 'invite_declined', schoolId: invite?.school_id, studentId: invite?.student_id, actorUserId: ctx.p.user.id });
  return say(ctx, 'No problem, nothing was linked. Ask your teacher for your own code.');
}

export async function welcome(ctx: Ctx) {
  if (persona(ctx.p).type === 'unknown') return say(ctx, NOT_LINKED);
  return help(ctx);
}

export async function help(ctx: Ctx) {
  const who = persona(ctx.p);
  if (who.type === 'unknown') return say(ctx, NOT_LINKED);
  if (who.type === 'student') {
    return say(ctx, `Send me:\n• "got it" when you see a task\n• what you're stuck on\n• a photo, file, voice note or typed answer to submit\n\n/today – what's due\n/switch – change student\n\nGot a new code? Just send it.`, [openApp(ctx.publicUrl, 'My work')]);
  }
  const teacherLines = ctx.p.teaching.length
    ? `Type a task, a change, or a question:\n• ${teacherExample(ctx.p.teaching[0].className)}\n• “Who is at risk this week?”\n\n/today – who to talk to\n`
    : '/today – how each class is doing\n';
  return say(ctx, `${teacherLines}/app – open the app\n/dashboard – open it in the browser\n/switch – change role`, [openApp(ctx.publicUrl)]);
}

/** A link that opens the dashboard in the phone's browser, already signed in. It works once. */
export async function dashboard(ctx: Ctx) {
  if (!ctx.publicUrl?.startsWith('https://')) return say(ctx, 'The browser dashboard needs this bot\'s https address, which is not set yet. Run /setup → Reconnect.');
  const url = await dashboardLink(ctx.env.TELEGRAM_BOT_TOKEN, ctx.publicUrl, ctx.p.user.tg_id);
  return say(ctx, 'Your dashboard, in the browser 🖥️\n\nThe link is for you only: it works once and stops in 10 minutes. If it opens inside Telegram, use ⋮ → Open in Chrome. Send /dashboard again for a new one.', [[{ text: 'Open dashboard', url }]]);
}

/** One Telegram account can be a teacher AND a coordinator, or hold two siblings. */
export async function showSwitch(ctx: Ctx) {
  const current = persona(ctx.p);
  const all = await loadPrincipal(ctx.db, ctx.p.user); // not narrowed to the teacher chosen now
  const options: Button[][] = [];
  const staffNow = current.type === 'staff';
  if (isStaff(all)) options.push([{ text: `${staffNow && !ctx.p.only ? '● ' : ''}Teacher / coordinator`, data: 'sw:staff' }]);
  const teachers = [...new Set(all.teaching.map((t) => t.displayName))];
  if (teachers.length > 1) {
    for (const name of teachers) {
      const theirs = all.teaching.filter((t) => t.displayName === name);
      const what = [...new Set(theirs.map((t) => t.subject).filter(Boolean))].join(', ');
      const where = theirs.map((t) => t.className).join(' + ');
      options.push([{ text: `${staffNow && ctx.p.only === name ? '● ' : ''}Only ${name} (${[what, where].filter(Boolean).join(' · ')})`, data: `sw:@${name}`.slice(0, 64) }]);
    }
  }
  for (const s of ctx.p.students) {
    const on = current.type === 'student' && current.student.studentId === s.studentId;
    options.push([{ text: `${on ? '● ' : ''}Student: ${s.name} (${s.className ?? 'no class'})`, data: `sw:${s.studentId}` }]);
  }
  if (options.length < 2) return say(ctx, 'You only have one role on this account.');
  return say(ctx, 'Who is using the chat right now?', options);
}

export async function switchTo(ctx: Ctx, target: string) {
  const all = await loadPrincipal(ctx.db, ctx.p.user);
  const teacher = target.startsWith('@') ? all.teaching.find((t) => `@${t.displayName}`.slice(0, 61) === target)?.displayName : undefined;
  const value = teacher ? `teacher:${teacher}`
    : target === 'staff' && isStaff(all) ? 'staff'
    : all.students.some((s) => String(s.studentId) === target) ? `student:${target}`
    : null;
  if (!value) return say(ctx, 'That role is not on this account.');
  await run(ctx.db, `UPDATE users SET acting_as = ? WHERE id = ?`, value, ctx.p.user.id);
  const user = (await one<any>(ctx.db, 'SELECT * FROM users WHERE id = ?', ctx.p.user.id))!;
  const next = persona(await loadPrincipal(ctx.db, user));
  return say(ctx, next.type === 'student' ? `Now chatting as ${next.student.name}.` : teacher ? `Now chatting as ${teacher} only.` : 'Now chatting as teacher / coordinator.');
}
