// A teacher's chat: "type it the way you would in WhatsApp". The model reads the message;
// code picks the class (only ones this teacher teaches), works out the date, and shows a
// card. Nothing is sent to students until the teacher taps it.

import { many, one, run } from '../lib/db';
import { record } from '../lib/log';
import { addDays, formatWhen, localParts, resolveDeadline, type DeadlineSpec } from '../lib/time';
import { deny, managedFilter, requireTeacherAssignment, requireTeacherWork, type TeachingGrant } from '../domain/access';
import { createDraft, getAssignment, sameDayWorkload, updateAssignment, cancelAssignment, publishAssignment } from '../domain/assignments';
import { composeDigest } from '../domain/digest';
import { schoolSummary } from '../domain/school';
import { giveFeedback, getWork, sendTeacherNote } from '../domain/work';
import { CONFIDENCE_FLOOR, interpretTeacher, type TeacherIntent } from '../llm/understand';
import { transcribe } from '../llm/client';
import { openApp } from '../messaging/render';
import { inQuietHours } from '../lib/time';
import { downloadFile, editMessage, type Button } from './api';
import { clearState, peekState, say, setState, sourceKey, takeState, type Ctx, type Incoming } from './context';
import { listNames, words } from '../lib/text';

/** Always shown with the teacher's own class, never someone else's. */
export const teacherExample = (className = '8B') => `“${className}: exercise 4.2 q1 to q8, bring it day after. Those who did the extra sheet can skip q8.”`;

const tzOf = (ctx: Ctx) => ctx.p.teaching[0]?.timezone ?? 'Asia/Kolkata';
const classKey = (name: string) => name.toUpperCase().replace(/CLASS|GRADE|SECTION|STD|[^A-Z0-9]/g, '');
const appUrl = (ctx: Ctx, query: string) => (ctx.publicUrl ? `${ctx.publicUrl}/?${query}` : null);

function uniqueClasses(ctx: Ctx): TeachingGrant[] {
  const seen = new Map<number, TeachingGrant>();
  for (const t of ctx.p.teaching) if (!seen.has(t.classId)) seen.set(t.classId, t);
  return [...seen.values()];
}

async function openAssignments(ctx: Ctx) {
  if (!ctx.p.teaching.length) return [];
  const mine = managedFilter(ctx.p);
  return many<{ id: number; class_name: string; title: string; instructions: string; due_at: string }>(
    ctx.db,
    `SELECT a.id, c.name AS class_name, a.title, a.instructions, a.due_at FROM assignments a JOIN classes c ON c.id = a.class_id
      WHERE ${mine.sql} AND a.status = 'published' AND a.due_at > ?
      ORDER BY a.due_at LIMIT 15`,
    ...mine.params, new Date(ctx.now.getTime() - 3 * 86400_000).toISOString(),
  );
}

const COURTESY = /^(thanks?( you)?|thx|ok(ay)?|noted|great|good|super|nice|👍|🙏)( (sir|mam|ma'?am|ji))?[\s.!👍🙏]*$/i;

export async function handleTeacher(ctx: Ctx, m: Incoming) {
  // A coordinator who teaches nothing has one thing to ask in chat: how the classes are doing.
  if (!ctx.p.teaching.length && ctx.p.coordinatorOf.length) return schoolBriefing(ctx);
  let text = m.text;

  if (m.file) {
    if (m.file.kind !== 'voice') return say(ctx, 'I can’t attach files to tasks yet. Describe the task in text or a voice note.');
    const audio = await downloadFile(ctx.env, m.file.fileId);
    const heard = audio ? await transcribe(ctx.env, audio.bytes, 'voice.ogg', m.file.mime ?? 'audio/ogg') : null;
    if (!heard) return say(ctx, 'I could not read that voice note. Please type it, or use the form.', [openApp(appUrl(ctx, 'new=1'), 'New task form')]);
    text = heard;
    await say(ctx, `🎙 I heard: “${heard}”`);
  }
  if (!text) return say(ctx, 'Send me text or a voice note: a task, a change, or a question. /help shows examples.');

  const state = await peekState(ctx);
  if (state?.state === 'feedback') {
    await setState(ctx, 'feedback_decide', { workId: state.data.workId, text, key: sourceKey(ctx, m.messageId) });
    return say(ctx, `Your feedback:\n“${text}”\n\nMark it as?`, [
      [{ text: '✅ Complete', data: 'fd:completed' }, { text: '🔁 Needs redo', data: 'fd:needs_revision' }],
      [{ text: '✖ Cancel', data: 'nvm' }],
    ]);
  }
  if (state?.state === 'reply') {
    await clearState(ctx);
    const scope = await requireTeacherWork(ctx.db, ctx.p, state.data.workId);
    await sendTeacherNote(ctx.db, (await getWork(ctx.db, scope.id))!, text, ctx.p.user.id, sourceKey(ctx, m.messageId));
    return say(ctx, `Sent to the student.${await quietNote(ctx)}`);
  }
  // A bare "thanks" or "ok" needs no model and no list of examples.
  if (state?.state !== 'need_due' && COURTESY.test(text)) return say(ctx, '👍 /today shows who to talk to.');

  let original = text;
  let forcedClass: number | undefined;
  if (state?.state === 'need_due') {
    await clearState(ctx);
    original = `${state.data.original}\nDue: ${text}`;
    forcedClass = state.data.classId;
  }

  const classes = uniqueClasses(ctx);
  if (!classes.length) return help(ctx);

  const open = await openAssignments(ctx);
  const tz = tzOf(ctx);
  const res = await interpretTeacher(ctx.env, {
    message: original,
    classes: ctx.p.teaching.map((t) => `${t.className}${t.subject ? ` (${t.subject})` : ''}`),
    now: ctx.now,
    tz,
    open: open.map((a, i) => ({ n: i + 1, className: a.class_name, title: a.title, due: formatWhen(a.due_at, tz), instructions: a.instructions })),
    actorUserId: ctx.p.user.id,
    schoolId: classes[0].schoolId,
  });
  if (!res.ok) {
    // Deterministic fallback: the app form does the same job without any model.
    return say(ctx, "I couldn't read that just now. Nothing was sent. Use the form instead — it works without AI.", [openApp(appUrl(ctx, 'new=1'), 'New task form')]);
  }
  const intent = res.data;
  if (intent.intent === 'who_needs_attention') return askedAbout(ctx, original, intent.class_name);
  if (intent.intent === 'other') return help(ctx);
  if (intent.confidence < CONFIDENCE_FLOOR) {
    return say(ctx, `I'm not sure what you meant, so nothing was sent. Say it another way, e.g. ${teacherExample(classes[0].className)} — or use the form.`, [openApp(appUrl(ctx, 'new=1'), 'New task form')]);
  }

  if (intent.intent === 'create_assignment') {
    return createFromIntent(ctx, intent, original, sourceKey(ctx, m.messageId), forcedClass);
  }

  if (!open.length) return say(ctx, 'There are no open tasks to change.');
  const guess = intent.assignment_number ? open[intent.assignment_number - 1] : undefined;
  const { target, choices } = taskMeant(ctx, original, open, guess);
  if (!target) {
    if (!choices.length) return say(ctx, 'I could not find that task in that class. /today shows what is open.');
    await setState(ctx, 'pick_change', { intent });
    return say(ctx, 'Which task do you mean?', choices.slice(0, 8).map((a) => [{ text: `${a.class_name}: ${a.title}`.slice(0, 60), data: `chg:${a.id}` }]));
  }
  return proposeChange(ctx, intent, target.id);
}

// Where a teacher addresses a class: the start of the message, or after "for", "to" or "class".
// "Do exercise 8A and 8B" is a textbook reference, not two classes.
const ADDRESSING = String.raw`(?:^\s*|\b(?:for|class(?:es)?|sections?|grade|std)\s+|(?<!\d\s)\bto\s+)(?:(?:class(?:es)?|sections?|grade|std)\s+)?`;
const SEPARATOR = String.raw`\s*(?:\band\b|&|,|\+|\/)\s*`;
const BOTH = new RegExp(String.raw`${ADDRESSING}(?:both|all)\s+(?:my\s+|the\s+)?(?:sections|classes)\b(?!\s+(?:of|in|from)\b)`, 'i');
const CLASS_LIST = new RegExp(String.raw`${ADDRESSING}(\d{1,2}\s?[a-z](?:${SEPARATOR}(?:\d{1,2}\s?)?[a-z]\b)+)`, 'i');

/** The classes listed where the teacher addresses a class: "8A and B: …" gives 8A and 8B. */
function classesListed(message: string): string[] {
  const list = CLASS_LIST.exec(message)?.[1];
  if (!list) return [];
  let grade = '';
  return list.split(new RegExp(SEPARATOR, 'i')).map((part) => {
    const [, number, letter] = /^(\d{1,2})?\s?([a-z])$/i.exec(part.trim()) ?? [];
    grade = number ?? grade;
    return `${grade}${letter}`.toUpperCase();
  });
}

/** `classId` is the section the teacher tapped. A task is always for exactly one section. */
export async function createFromIntent(ctx: Ctx, intent: TeacherIntent, original: string, key: string, classId?: number) {
  const classes = uniqueClasses(ctx);
  // Which classes are addressed is read from the teacher's own words, not from the model.
  const listed = classesListed(original);
  const mine = BOTH.test(original) ? classes : classes.filter((c) => listed.includes(classKey(c.className)));
  const notMine = listed.filter((key) => !classes.some((c) => classKey(c.className) === key));
  // Two sections never share a task, even for the same homework: ask which one.
  const several = !classId && mine.length > 1;
  let grant = classId ? classes.find((c) => c.classId === classId)
    : !several && notMine.length && mine.length === 1 ? mine[0] : undefined;

  // "8A and 8B" somewhere we did not read it as an address: ask which, rather than refuse.
  const unclearList = !grant && classes.length > 1 && /\band\b|&|,|\+|\/|\bboth\b|\ball\b/i.test(intent.class_name ?? '');
  if (!grant && !several && intent.class_name && !unclearList) {
    grant = classes.find((c) => classKey(c.className) === classKey(intent.class_name!));
    if (!grant) {
      // The class was named but is not theirs: refuse, and keep a record of the attempt.
      const exists = await one<{ id: number }>(ctx.db, `SELECT id FROM classes WHERE school_id = ? AND upper(name) = ?`, classes[0].schoolId, classKey(intent.class_name));
      if (exists) await deny(ctx.db, ctx.p, `create assignment for class ${exists.id}`).catch(() => {});
      return say(ctx, `You don’t teach ${intent.class_name}, so I can’t post there. Your class${classes.length > 1 ? 'es' : ''}: ${classes.map((c) => c.className).join(', ')}.`);
    }
  }
  if (!grant && !several && !unclearList) {
    const bySubject = intent.subject ? ctx.p.teaching.filter((t) => t.subject?.toLowerCase() === intent.subject!.toLowerCase()) : [];
    if (classes.length === 1) grant = classes[0];
    else if (bySubject.length === 1) grant = bySubject[0];
  }
  if (!grant) {
    await setState(ctx, 'pick_class', { intent, original, key });
    const choice = several ? mine : classes;
    const why = several || unclearList ? 'Each section gets its own task, so choose one. Send it again for the other.\n\n' : '';
    return say(ctx, `${why}Which class is this for?`, [choice.map((c) => ({ text: c.className, data: `cls:${c.classId}` }))]);
  }

  if (!intent.title && !intent.instructions) return say(ctx, `What should they do? For example: ${teacherExample(grant.className)}`);

  const due = resolveDeadline(intent.deadline as DeadlineSpec | null, ctx.now, grant.timezone);
  if (!due.ok) {
    await setState(ctx, 'need_due', { intent, original, key, classId: grant.classId });
    const why = due.reason === 'past' ? 'That time has already passed.' : due.reason === 'too_far' ? 'That date is very far away.' : '';
    return say(ctx, `${why} When is it due? Tap one, or type it (e.g. “Monday 6pm”).`.trim(), [
      [{ text: 'Tomorrow', data: 'due:1' }, { text: 'In 2 days', data: 'due:2' }, { text: 'In a week', data: 'due:7' }],
      [{ text: '✖ Cancel', data: 'nvm' }],
    ]);
  }

  // "Only for Aarav and Diya": names are matched to the roster by code, never guessed.
  let targetIds: number[] | null = null;
  if (intent.student_names.length) {
    const roster = await classRoster(ctx, grant.classId);
    const ids: number[] = [];
    const unknown: string[] = [];
    for (const wanted of intent.student_names) {
      const w = wanted.trim().toLowerCase();
      const hits = roster.filter((s) => s.name.toLowerCase() === w || s.name.toLowerCase().split(' ')[0] === w);
      if (hits.length === 1) ids.push(hits[0].id);
      else unknown.push(wanted);
    }
    if (unknown.length) return say(ctx, `I couldn’t match ${unknown.join(', ')} to exactly one student in ${grant.className}. Send it again with full names.`);
    targetIds = ids;
  }

  const warning = notMine.length ? `⚠️ You don’t teach ${notMine.join(' or ')}, so there is no draft for it.` : undefined;
  // A task is filed under a subject this teacher actually teaches there, whatever the model guessed.
  const theirs = ctx.p.teaching.filter((t) => t.classId === grant.classId && t.subject).map((t) => t.subject!);
  const subject = theirs.find((s) => s.toLowerCase() === intent.subject?.toLowerCase()) ?? theirs[0] ?? intent.subject ?? null;
  const { assignment } = await createDraft(ctx.db, {
    schoolId: grant.schoolId,
    classId: grant.classId,
    teacherId: ctx.p.user.id,
    subject,
    title: intent.title ?? intent.instructions!.slice(0, 60),
    instructions: intent.instructions ?? intent.title!,
    dueAt: due.dueAt.toISOString(),
    targetIds,
    sourceKey: key,
  });
  return showDraft(ctx, assignment.id, !!intent.deadline?.said_next, warning);
}

const classRoster = (ctx: Ctx, classId: number) => many<{ id: number; name: string; user_id: number | null }>(
  ctx.db, `SELECT s.id, s.name, s.user_id FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? ORDER BY s.name`, classId,
);

/** Telegram allows 100 buttons on a message; a bigger class is picked in the app. */
const MOST_NAMES = 80;

/** First names, with an initial or the full name only where two students share one. */
function buttonNames(roster: { name: string }[]): string[] {
  const first = roster.map((r) => r.name.split(' ')[0]);
  const shared = (list: string[], v: string) => list.indexOf(v) !== list.lastIndexOf(v);
  const initial = roster.map((r, i) => (shared(first, first[i]) ? `${first[i]} ${r.name.split(' ')[1]?.[0] ?? ''}` : first[i]));
  return roster.map((r, i) => (shared(initial, initial[i]) ? r.name : initial[i]));
}

/** The sections where this teacher takes the draft's subject: the only places it can be moved to. */
function sections(ctx: Ctx, a: { subject: string | null }): TeachingGrant[] {
  const seen = new Map<number, TeachingGrant>();
  for (const t of ctx.p.teaching) if ((t.subject ?? '').toLowerCase() === (a.subject ?? '').toLowerCase()) seen.set(t.classId, t);
  return [...seen.values()].sort((x, y) => x.className.localeCompare(y.className));
}

/** The draft and who it is for. `redraw` updates the card in place after a tap on it. */
export async function showDraft(ctx: Ctx, assignmentId: number, saidNext = false, warning?: string, redraw = false) {
  const a = await getAssignment(ctx.db, assignmentId);
  if (!a || a.status !== 'draft') return say(ctx, 'That draft is no longer open.');
  const grant = ctx.p.teaching.find((t) => t.classId === a.class_id)!;
  const tz = grant.timezone;
  const targets: number[] = a.target_ids ? JSON.parse(a.target_ids) : [];
  const roster = await classRoster(ctx, a.class_id);
  const picked = roster.filter((r) => targets.includes(r.id));
  const notJoined = (picked.length ? picked : roster).filter((r) => r.user_id == null).length;
  const clash = await sameDayWorkload(ctx.db, a.class_id, a.due_at, tz, a.id);
  const choosable = roster.length > 1 && roster.length <= MOST_NAMES;

  const lines = [
    `📝 Draft for ${grant.className}${a.subject ? ` · ${a.subject}` : ''}`,
    '',
    a.title,
    a.instructions,
    '',
    `⏰ Due ${formatWhen(a.due_at, tz)}`,
    `👥 ${picked.length ? listNames(picked.map((r) => r.name), 8) : `Whole class (${roster.length})`}${notJoined ? ` — ${notJoined} not joined yet` : ''}`,
  ];
  if (clash.length) {
    lines.push(`⚠️ ${grant.className} already has ${clash.length} other task${clash.length > 1 ? 's' : ''} due that day: ${clash.map((c) => `${c.title}${c.teacher ? ` (${c.teacher})` : ''}`).join(', ')}`);
  }
  if (warning) lines.push(warning);
  if (choosable) lines.push('', picked.length ? 'Tap a name to add or remove it.' : 'For only some students, tap their names below.');

  const buttons: Button[][] = [];
  const tabs = sections(ctx, a);
  if (tabs.length > 1) buttons.push(tabs.map((t) => ({ text: `${t.classId === a.class_id ? '● ' : ''}${t.className}`, data: `sec:${a.id}:${t.classId}` })));
  buttons.push([{ text: `✅ Send to students (${picked.length ? `${picked.length} picked` : `all ${roster.length}`})`, data: `pub:${a.id}` }]);
  const edit = appUrl(ctx, `assignment=${a.id}`);
  buttons.push([
    { text: '📅 +1 day', data: `plus:${a.id}:1` },
    ...(saidNext ? [{ text: '📅 I meant a week later', data: `plus:${a.id}:7` }] : []),
    ...(edit ? [{ text: '✏️ Edit', webApp: edit }] : []),
    { text: '✖ Discard', data: `disc:${a.id}` },
  ]);
  if (picked.length) buttons.push([{ text: '👥 Whole class instead', data: `who:${a.id}:0` }]);
  if (choosable) {
    const names = buttonNames(roster);
    const chips = roster.map((r, i) => ({ text: `${targets.includes(r.id) ? '✓ ' : ''}${names[i]}`, data: `who:${a.id}:${r.id}` }));
    for (let i = 0; i < chips.length; i += 3) buttons.push(chips.slice(i, i + 3));
  }
  const text = lines.join('\n');
  if (redraw && ctx.tapped) {
    try {
      return await editMessage(ctx.env, ctx.chatId, ctx.tapped, text, buttons);
    } catch {
      // The old card could not be changed: send a fresh one instead.
    }
  }
  return say(ctx, text, buttons);
}

async function openDraft(ctx: Ctx, assignmentId: number) {
  await requireTeacherAssignment(ctx.db, ctx.p, assignmentId);
  const a = (await getAssignment(ctx.db, assignmentId))!;
  return a.status === 'draft' ? a : null;
}

/** Ticks or unticks one student on a draft; 0 goes back to the whole class. */
export async function pickStudent(ctx: Ctx, assignmentId: number, studentId: number) {
  const a = await openDraft(ctx, assignmentId);
  if (!a) return say(ctx, 'That one is already sent.');
  if (!studentId) {
    await run(ctx.db, `UPDATE assignments SET target_ids = NULL WHERE id = ? AND status = 'draft'`, a.id);
  } else {
    // Only a student of this section can be on its list.
    const inClass = await one(ctx.db, `SELECT 1 AS x FROM enrolments WHERE class_id = ? AND student_id = ? AND active = 1`, a.class_id, studentId);
    if (!inClass) return deny(ctx.db, ctx.p, `student ${studentId} for class ${a.class_id}`);
    // One statement, so two quick taps cannot overwrite each other.
    await run(
      ctx.db,
      `UPDATE assignments SET target_ids = CASE
          WHEN EXISTS (SELECT 1 FROM json_each(COALESCE(target_ids, '[]')) WHERE value = ?1)
            THEN (SELECT NULLIF(json_group_array(value), '[]') FROM json_each(target_ids) WHERE value <> ?1)
          ELSE json_insert(COALESCE(target_ids, '[]'), '$[#]', ?1) END
        WHERE id = ?2 AND status = 'draft'`,
      studentId, a.id,
    );
  }
  return showDraft(ctx, a.id, false, undefined, true);
}

/** Moves a draft to the teacher's other section. It stays one task for one section. */
export async function switchSection(ctx: Ctx, assignmentId: number, classId: number) {
  const a = await openDraft(ctx, assignmentId);
  if (!a) return say(ctx, 'That one is already sent.');
  const to = sections(ctx, a).find((t) => t.classId === classId);
  if (!to) return deny(ctx.db, ctx.p, `class ${classId}`);
  if (to.classId === a.class_id) return;
  await run(ctx.db, `UPDATE assignments SET class_id = ?, target_ids = NULL WHERE id = ? AND status = 'draft'`, to.classId, a.id);
  return showDraft(ctx, a.id, false, undefined, true);
}

export async function moveDraft(ctx: Ctx, assignmentId: number, days: number) {
  await requireTeacherAssignment(ctx.db, ctx.p, assignmentId);
  const a = (await getAssignment(ctx.db, assignmentId))!;
  if (a.status !== 'draft') return say(ctx, 'That one is already sent. Tell me the new date instead.');
  await run(ctx.db, `UPDATE assignments SET due_at = ? WHERE id = ? AND status = 'draft'`, addDays(a.due_at, days), a.id);
  return showDraft(ctx, a.id);
}

export async function publish(ctx: Ctx, assignmentId: number) {
  await requireTeacherAssignment(ctx.db, ctx.p, assignmentId);
  const r = await publishAssignment(ctx.db, assignmentId, ctx.p.user.id);
  if (r.status !== 'published') return say(ctx, r.status === 'already' ? 'Already sent ✅' : 'That task was cancelled.');
  const missing = r.unlinked.length ? `\nNot joined yet: ${listNames(r.unlinked)} (share their invite codes from the app).` : '';
  return say(ctx, `✅ Assigned to ${r.recipients} student${r.recipients === 1 ? '' : 's'}.${missing}${await quietNote(ctx)}`, [openApp(appUrl(ctx, `assignment=${assignmentId}`), 'Track in app')]);
}

async function quietNote(ctx: Ctx) {
  const s = await one<{ quiet_start: string; quiet_end: string; timezone: string }>(
    ctx.db, `SELECT quiet_start, quiet_end, timezone FROM schools WHERE id = ?`, ctx.p.teaching[0]?.schoolId ?? 0,
  );
  if (!s || !inQuietHours(ctx.now, s.quiet_start, s.quiet_end, s.timezone)) return '';
  return `\n🌙 It's quiet hours, so students will get it at ${s.quiet_end}.`;
}

export async function proposeChange(ctx: Ctx, intent: TeacherIntent, assignmentId: number) {
  await requireTeacherAssignment(ctx.db, ctx.p, assignmentId);
  const a = (await getAssignment(ctx.db, assignmentId))!;
  const grant = ctx.p.teaching.find((t) => t.classId === a.class_id)!;
  const tz = grant.timezone;
  const token = crypto.randomUUID().slice(0, 8);

  if (intent.intent === 'cancel_assignment') {
    return say(ctx, `Cancel “${a.title}” for ${grant.className}? Students who have it will be told.`, [
      [{ text: 'Yes, cancel it', data: `cxl:${a.id}` }, { text: 'Keep it', data: 'nvm' }],
    ]);
  }

  let dueAt: string | null = null;
  if (intent.deadline && intent.deadline.type !== 'none') {
    const spec = { ...(intent.deadline as DeadlineSpec) };
    if (!spec.time && !spec.part_of_day) {
      // "Now due Monday" keeps the old time of day.
      const old = localParts(new Date(a.due_at), tz);
      spec.time = `${String(old.hour).padStart(2, '0')}:${String(old.minute).padStart(2, '0')}`;
    }
    const due = resolveDeadline(spec, ctx.now, tz);
    if (!due.ok) return say(ctx, 'I could not work out a future date from that. Try “move it to Monday 6pm”.');
    dueAt = due.dueAt.toISOString();
  }
  const instructions = intent.instructions && intent.instructions !== a.instructions ? intent.instructions : null;
  const title = intent.title && intent.title !== a.title ? intent.title : null;
  if (!dueAt && !instructions && !title) return say(ctx, `What should change in “${a.title}”?`);

  // "Move it to Saturday" can mean the coming one, which may be before the date students have.
  const weekLater = !!dueAt && dueAt < a.due_at && intent.deadline?.type === 'weekday';
  return showChange(ctx, a, { token, assignmentId: a.id, dueAt, instructions, title, weekLater, namedSome: intent.student_names.length > 0 });
}

interface Change { token: string; assignmentId: number; dueAt: string | null; instructions: string | null; title: string | null; weekLater: boolean; namedSome: boolean }

async function showChange(ctx: Ctx, a: NonNullable<Awaited<ReturnType<typeof getAssignment>>>, change: Change) {
  const grant = ctx.p.teaching.find((t) => t.classId === a.class_id)!;
  const tz = grant.timezone;
  const { token, dueAt, instructions, title } = change;
  const lines = [`✏️ Change “${a.title}” (${grant.className})`];
  if (dueAt) lines.push(`Due: ${formatWhen(a.due_at, tz)} → ${formatWhen(dueAt, tz)}`);
  if (dueAt && dueAt < a.due_at) lines.push('⚠️ That is earlier than the date students have now.');
  if (title) lines.push(`Name: ${title}`);
  if (instructions) lines.push(`Instructions will read:\n${instructions}`);
  // A change is for everyone who has the task; say so when the teacher named only some.
  if (change.namedSome) lines.push('⚠️ This changes it for everyone who has the task, not only the students you named.');
  await setState(ctx, 'change', { ...change });
  const buttons: Button[][] = [[{ text: '✅ Apply & tell students', data: `apply:${token}` }, { text: '✖ Leave it', data: 'nvm' }]];
  if (change.weekLater) buttons.push([{ text: '📅 I meant a week later', data: `week:${token}` }]);
  return say(ctx, lines.join('\n\n'), buttons);
}

export async function aWeekLater(ctx: Ctx, token: string) {
  const state = await peekState(ctx);
  const change = state?.state === 'change' ? (state.data as unknown as Change) : null;
  if (!change?.dueAt || change.token !== token) return say(ctx, 'That change was already applied or has expired.');
  await requireTeacherAssignment(ctx.db, ctx.p, change.assignmentId);
  const a = (await getAssignment(ctx.db, change.assignmentId))!;
  return showChange(ctx, a, { ...change, dueAt: addDays(change.dueAt, 7), weekLater: false });
}

export async function applyChange(ctx: Ctx, token: string) {
  const pending = await takeState(ctx, 'change');
  if (!pending || pending.token !== token) return say(ctx, 'That change was already applied or has expired.');
  await requireTeacherAssignment(ctx.db, ctx.p, pending.assignmentId);
  const r = await updateAssignment(ctx.db, pending.assignmentId, pending, ctx.p.user.id);
  return say(ctx, r.changed ? `✅ Updated. Students who already had it are being told.${await quietNote(ctx)}` : 'Nothing to change.');
}

export async function cancel(ctx: Ctx, assignmentId: number) {
  await requireTeacherAssignment(ctx.db, ctx.p, assignmentId);
  const r = await cancelAssignment(ctx.db, assignmentId, ctx.p.user.id);
  return say(ctx, r.changed ? `❌ Cancelled. Students who had it are being told.${await quietNote(ctx)}` : 'Already cancelled.');
}

export async function feedbackDecision(ctx: Ctx, decision: 'completed' | 'needs_revision') {
  const pending = await takeState(ctx, 'feedback_decide');
  if (!pending) return say(ctx, 'That feedback was already sent or has expired.');
  await requireTeacherWork(ctx.db, ctx.p, pending.workId);
  const r = await giveFeedback(ctx.db, { workId: pending.workId, teacherId: ctx.p.user.id, text: pending.text, decision, sourceKey: pending.key });
  const replies = { sent: `✅ Feedback sent.${await quietNote(ctx)}`, duplicate: 'Already sent ✅', not_allowed: 'That work is not waiting for review any more.' };
  return say(ctx, replies[r]);
}

/** The teacher's classes that a message names: "how is 8B doing?" */
function classesSaid(ctx: Ctx, message: string): TeachingGrant[] {
  return uniqueClasses(ctx).filter((c) => {
    const [, grade, section] = /^(\d+)([A-Z])$/.exec(classKey(c.className)) ?? [];
    return !!grade && new RegExp(String.raw`\b${grade}\s?-?\s?${section}\b(?!\.?m)`, 'i').test(message);
  });
}

/**
 * Which task a change or cancellation is for. Two sections often have the same homework, so
 * the teacher is asked unless the words settle on one section: the model's guess never
 * carries a change from 8A over to 8B.
 */
function taskMeant<T extends { class_name: string; title: string }>(ctx: Ctx, message: string, open: T[], guess: T | undefined) {
  const said = new Set(words(message));
  const score = (a: T) => {
    const hits = words(a.title).filter((w) => said.has(w));
    // A bare number only breaks a tie: "extend by 4 days" is not about "Lesson 4".
    return hits.some((w) => !/^\d+$/.test(w)) ? hits.length : 0;
  };
  const mentioned = open.filter((a) => score(a) > 0);
  const classes = classesSaid(ctx, message).map((c) => c.className);
  let choices = mentioned.length ? mentioned : open;
  if (classes.length === 1) choices = choices.filter((a) => a.class_name === classes[0]);
  // The closest matches of each section, so "the poem" does not also offer every "read" task.
  const top = choices.filter((a) => score(a) === Math.max(...choices.filter((b) => b.class_name === a.class_name).map(score)));
  if (new Set(top.map((a) => a.class_name)).size > 1) return { target: undefined, choices: top };
  const target = top.length === 1 ? top[0] : guess && top.includes(guess) ? guess : undefined;
  return { target, choices: top };
}

/** "How is 8B doing?" is answered for 8B. The class is read from the teacher's own words. */
async function askedAbout(ctx: Ctx, message: string, className: string | null) {
  const classes = uniqueClasses(ctx);
  const named = classesSaid(ctx, message);
  if (named.length === 1 && classes.length > 1) return briefing(ctx, named[0]);
  const key = className ? classKey(className) : '';
  if (!named.length && key && !ctx.p.coordinatorOf.length && !classes.some((c) => classKey(c.className) === key)) {
    const exists = await one(ctx.db, `SELECT id FROM classes WHERE school_id = ? AND upper(name) = ?`, classes[0].schoolId, key);
    if (exists) return say(ctx, `You don’t teach ${key}. Your class${classes.length > 1 ? 'es' : ''}: ${classes.map((c) => c.className).join(', ')}.`);
  }
  return briefing(ctx);
}

export async function briefing(ctx: Ctx, only?: TeachingGrant) {
  await record(ctx.db, { type: 'triage_viewed', actorUserId: ctx.p.user.id, schoolId: ctx.p.teaching[0]?.schoolId, detail: 'chat' });
  const scope = only ? { ...ctx.p, teaching: ctx.p.teaching.filter((t) => t.classId === only.classId) } : ctx.p;
  const mine = await composeDigest(ctx.env, scope, ctx.now);
  const school = !only && ctx.p.coordinatorOf.length ? `\n\n${await schoolSummary(ctx.db, ctx.p.coordinatorOf, ctx.now)}` : '';
  return say(ctx, (only ? `${only.className} only\n\n` : '') + mine + school, [openApp(ctx.publicUrl, 'Open the list')]);
}

export async function schoolBriefing(ctx: Ctx) {
  return say(ctx, await schoolSummary(ctx.db, ctx.p.coordinatorOf, ctx.now), [openApp(ctx.publicUrl, 'Open school view')]);
}

export function help(ctx: Ctx) {
  return say(
    ctx,
    `Tell me things like:\n• ${teacherExample(ctx.p.teaching[0]?.className)}\n• “Lab report is due Monday not Friday”\n• “Cancel the lab report”\n• “Who is at risk this week?”\n\nCommands: /today /new /app /switch`,
    [openApp(ctx.publicUrl)],
  );
}
