// A teacher's chat: "type it the way you would in WhatsApp". The model reads the message;
// code picks the class (only ones this teacher teaches), works out the date, and shows a
// card. Nothing is sent to students until the teacher taps it.

import { getSetting, many, nowIso, one, run } from '../lib/db';
import { record } from '../lib/log';
import { addDays, formatWhen, localParts, resolveDeadline, type DeadlineSpec } from '../lib/time';
import { bothSections, deny, managedFilter, requireTaskSet, requireTeacherAssignment, requireTeacherWork, sectionGroups, type TeachingGrant, type UploadRow } from '../domain/access';
import { createDraft, getAssignment, sameDayWorkload, updateAssignment, cancelAssignment, publishAssignment } from '../domain/assignments';
import { attach, copyTaskFiles, removeDraftFiles, sendWorkFiles, taskFiles, trayFile, trayUploads } from '../domain/attachments';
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

  if (m.file && m.file.kind !== 'voice') {
    // A photo or a file goes where the chat is waiting for one. With words on it and nothing waiting, the
    // words are the task, and the file goes with it.
    if (await teacherFile(ctx, m)) return;
    text = m.text;
  } else if (m.file) {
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
    return decisionCard(ctx, text);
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
    return createFromIntent(ctx, intent, original, sourceKey(ctx, m.messageId), forcedClass, m.albumId);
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

/** The decision on a piece of feedback: what it says, how many files go with it, and how to mark it. */
async function decisionCard(ctx: Ctx, text: string) {
  const n = (await trayUploads(ctx.db, ctx.p.user.id, ctx.now)).length;
  const said = [text && `“${text}”`, n && `📎 ${n} file${n === 1 ? '' : 's'}`].filter(Boolean).join('\n');
  return say(ctx, `Your feedback:\n${said}\n\nMark it as?`, [
    [{ text: '✅ Complete', data: 'fd:completed' }, { text: '🔁 Needs redo', data: 'fd:needs_revision' }],
    [{ text: '✖ Cancel', data: 'nvm' }],
  ]);
}

/**
 * Photos or files picked together arrive as separate messages with one album id. The first one looked
 * at claims it and answers; the rest read what it decided, so one album gets one answer.
 */
async function claimAlbum(ctx: Ctx, albumId: string | undefined, target: Record<string, unknown>) {
  if (!albumId) return { first: true, target };
  const key = `album:${ctx.chatId}:${albumId}`;
  const made = await run(ctx.db, `INSERT OR IGNORE INTO settings (key, value) VALUES (?,?)`, key, JSON.stringify({ ...target, at: nowIso(ctx.now) }));
  if (made) return { first: true, target };
  const row = await getSetting(ctx.db, key);
  return { first: false, target: (row ? JSON.parse(row) : {}) as Record<string, any> };
}

/** The drafts an album went to, so pieces that come in after the draft was made join it. */
const albumMadeDrafts = (ctx: Ctx, albumId: string, ids: number[]) =>
  run(ctx.db, `UPDATE settings SET value = ? WHERE key = ?`, JSON.stringify({ kind: 'draft', ids, at: nowIso(ctx.now) }), `album:${ctx.chatId}:${albumId}`);

/**
 * Sends a file to the student as part of a reply. `words` opens the message (empty when the file is all
 * there is); null adds to a message already sent (the rest of an album).
 */
async function replyWith(ctx: Ctx, workId: number, upload: UploadRow, key: string, words: string | null) {
  const scope = await requireTeacherWork(ctx.db, ctx.p, workId);
  const work = (await getWork(ctx.db, scope.id))!;
  if (words !== null) await sendTeacherNote(ctx.db, work, words, ctx.p.user.id, key, 1);
  await sendWorkFiles(ctx.db, work, 'note', await attach(ctx.db, [upload], { purpose: 'note', workId: work.id, ref: key }));
}

/** Puts a file on drafts that have not gone out. Returns how many drafts took it. */
async function addToDrafts(ctx: Ctx, ids: number[], upload: UploadRow) {
  let n = 0;
  for (const id of ids) {
    const draft = await openDraft(ctx, id);
    if (!draft) continue;
    await attach(ctx.db, [upload], { purpose: 'task', assignmentId: draft.id });
    n++;
  }
  return n;
}

/**
 * A photo or file from a teacher. What the chat is waiting for decides where it goes: a reply goes to the
 * student now; feedback keeps it for the decision; "add a file" puts it on the draft. Anything else holds
 * it for the task about to be described. Returns false when it carries the words of a new task (the
 * caption), which then go on as if typed.
 */
async function teacherFile(ctx: Ctx, m: Incoming): Promise<boolean> {
  const state = await peekState(ctx);
  const caption = m.text.trim();
  const upload = await trayFile(ctx.db, ctx.p, m.file!);

  if (state?.state === 'reply') {
    const { first, target } = await claimAlbum(ctx, m.albumId, { kind: 'reply', workId: state.data.workId });
    // The words (if any) go once; each file follows. "Sent" is said once for the whole album.
    await replyWith(ctx, Number(target.workId ?? state.data.workId), upload, sourceKey(ctx, m.messageId), first ? caption : null);
    if (first) {
      await clearState(ctx);
      await say(ctx, `Sent to the student.${await quietNote(ctx)}`);
    }
    return true;
  }

  if (state?.state === 'feedback' || state?.state === 'feedback_decide') {
    const { first } = await claimAlbum(ctx, m.albumId, { kind: 'feedback' });
    if (state.state === 'feedback_decide') {
      if (first) await say(ctx, '📎 Added. Choose Complete or Needs redo on the card above.');
      return true;
    }
    if (!first) return true;
    await setState(ctx, 'feedback_decide', { workId: state.data.workId, text: caption, key: sourceKey(ctx, m.messageId) });
    await decisionCard(ctx, caption);
    return true;
  }

  if (state?.state === 'draft_files') {
    const { first } = await claimAlbum(ctx, m.albumId, { kind: 'draft_files' });
    const ids = state.data.ids as number[];
    const n = await addToDrafts(ctx, ids, upload);
    // The card again, so the file shows on it and its buttons are current. Send more, or tap Send.
    if (first) await (n ? (ids.length > 1 ? showSet(ctx, ids) : showDraft(ctx, ids[0])) : say(ctx, 'That draft has already gone out. Add the file to it from the app.'));
    return true;
  }

  const { first, target } = await claimAlbum(ctx, m.albumId, { kind: 'tray' });
  // The rest of an album that was already answered goes where the first piece went.
  if (!first && target.kind === 'draft') {
    await addToDrafts(ctx, target.ids as number[], upload);
    return true;
  }
  if (!first && target.kind === 'reply') {
    await replyWith(ctx, Number(target.workId), upload, sourceKey(ctx, m.messageId), null);
    return true;
  }
  if (caption) return false;
  if (first) await say(ctx, `📎 Got it. Now tell me the task (for example ${teacherExample(ctx.p.teaching[0]?.className)}), or send more files first.`);
  return true;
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

/**
 * `classId` is the section the teacher tapped, or 0 for "Both". A task is for one section. The one
 * exception is a teacher who takes the same subject in two sections: "Both" makes a task for each,
 * together, and each section's task is its own from then on.
 */
export async function createFromIntent(ctx: Ctx, intent: TeacherIntent, original: string, key: string, classId?: number, albumId?: string) {
  const classes = uniqueClasses(ctx);
  // Which classes are addressed is read from the teacher's own words, not from the model.
  const listed = classesListed(original);
  const mine = BOTH.test(original) ? classes : classes.filter((c) => listed.includes(classKey(c.className)));
  const notMine = listed.filter((key) => !classes.some((c) => classKey(c.className) === key));
  // Both sections at once is for whole sections: naming students means choosing one section.
  const together = intent.student_names.length ? null : bothSections(ctx.p, intent.subject);
  if (classId === 0 && !together) return deny(ctx.db, ctx.p, 'a task for both sections');
  const unset = classId == null;
  const both = classId === 0 ? together!.sections
    : unset && together && mine.length > 1 && mine.every((c) => together.sections.some((s) => s.classId === c.classId)) ? mine : null;
  // Everyone else: two sections never share a task, even for the same homework, so ask which one.
  const several = unset && !both && mine.length > 1;
  let grant = classId ? classes.find((c) => c.classId === classId)
    : !both && !several && notMine.length && mine.length === 1 ? mine[0] : undefined;

  // "8A and 8B" somewhere we did not read it as an address: ask which, rather than refuse.
  const unclearList = !both && !grant && classes.length > 1 && /\band\b|&|,|\+|\/|\bboth\b|\ball\b/i.test(intent.class_name ?? '');
  if (!both && !grant && !several && intent.class_name && !unclearList) {
    grant = classes.find((c) => classKey(c.className) === classKey(intent.class_name!));
    if (!grant) {
      // The class was named but is not theirs: refuse, and keep a record of the attempt.
      const exists = await one<{ id: number }>(ctx.db, `SELECT id FROM classes WHERE school_id = ? AND upper(name) = ?`, classes[0].schoolId, classKey(intent.class_name));
      if (exists) await deny(ctx.db, ctx.p, `create assignment for class ${exists.id}`).catch(() => {});
      return say(ctx, `You don’t teach ${intent.class_name}, so I can’t post there. Your class${classes.length > 1 ? 'es' : ''}: ${classes.map((c) => c.className).join(', ')}.`);
    }
  }
  if (!both && !grant && !several && !unclearList) {
    const bySubject = intent.subject ? ctx.p.teaching.filter((t) => t.subject?.toLowerCase() === intent.subject!.toLowerCase()) : [];
    if (classes.length === 1) grant = classes[0];
    else if (bySubject.length === 1) grant = bySubject[0];
  }
  if (!both && !grant) {
    await setState(ctx, 'pick_class', { intent, original, key });
    const choice = several ? mine : classes;
    // A phone that holds several teachers cannot tell whose subject this is: say how to name it.
    const named = intent.student_names.length ? [] : sectionGroups(ctx.p).map((g) => g.subject);
    const why = !together && (several || unclearList)
      ? `Each section gets its own task, so choose one. Send it again for the other.${named.length ? ` To give both at once, name the subject (${named.join(' or ')}).` : ''}\n\n`
      : '';
    return say(ctx, `${why}Which class is this for?`, [[
      ...choice.map((c) => ({ text: c.className, data: `cls:${c.classId}` })),
      ...(together ? [{ text: together.sections.length === 2 ? 'Both' : 'All of them', data: 'cls:0' }] : []),
    ]]);
  }

  const targets = both ?? [grant!];
  if (!intent.title && !intent.instructions) return say(ctx, `What should they do? For example: ${teacherExample(targets[0].className)}`);

  const due = resolveDeadline(intent.deadline as DeadlineSpec | null, ctx.now, targets[0].timezone);
  if (!due.ok) {
    // The Both button is remembered as 0; sections the teacher typed are read from their words again.
    await setState(ctx, 'need_due', { intent, original, key, classId: classId === 0 ? 0 : both ? undefined : grant!.classId });
    const why = due.reason === 'past' ? 'That time has already passed.' : due.reason === 'too_far' ? 'That date is very far away.' : '';
    return say(ctx, `${why} When is it due? Tap one, or type it (e.g. “Monday 6pm”).`.trim(), [
      [{ text: 'Tomorrow', data: 'due:1' }, { text: 'In 2 days', data: 'due:2' }, { text: 'In a week', data: 'due:7' }],
      [{ text: '✖ Cancel', data: 'nvm' }],
    ]);
  }

  // "Only for Aarav and Diya": names are matched to the roster by code, never guessed.
  let targetIds: number[] | null = null;
  if (intent.student_names.length) {
    const roster = await classRoster(ctx, targets[0].classId);
    const ids: number[] = [];
    const unknown: string[] = [];
    for (const wanted of intent.student_names) {
      const w = wanted.trim().toLowerCase();
      const hits = roster.filter((s) => s.name.toLowerCase() === w || s.name.toLowerCase().split(' ')[0] === w);
      if (hits.length === 1) ids.push(hits[0].id);
      else unknown.push(wanted);
    }
    if (unknown.length) return say(ctx, `I couldn’t match ${unknown.join(', ')} to exactly one student in ${targets[0].className}. Send it again with full names.`);
    targetIds = ids;
  }

  const warning = notMine.length ? `⚠️ You don’t teach ${notMine.join(' or ')}, so there is no draft for it.` : undefined;
  // Files sent just before (or with) these words go on every draft made from them.
  const files = await trayUploads(ctx.db, ctx.p.user.id, ctx.now);
  const made: number[] = [];
  for (const g of targets) {
    // A task is filed under a subject this teacher actually teaches there, whatever the model guessed.
    const theirs = ctx.p.teaching.filter((t) => t.classId === g.classId && t.subject).map((t) => t.subject!);
    const subject = both ? together!.subject : theirs.find((s) => s.toLowerCase() === intent.subject?.toLowerCase()) ?? theirs[0] ?? intent.subject ?? null;
    const { assignment } = await createDraft(ctx.db, {
      schoolId: g.schoolId,
      classId: g.classId,
      teacherId: ctx.p.user.id,
      subject,
      title: intent.title ?? intent.instructions!.slice(0, 60),
      instructions: intent.instructions ?? intent.title!,
      dueAt: due.dueAt.toISOString(),
      targetIds: both ? null : targetIds,
      // The first section keeps the message's own key; the others hang off it, so asking again finds the same drafts.
      sourceKey: g === targets[0] ? key : `${key}:with:${g.classId}`,
    });
    await attach(ctx.db, files, { purpose: 'task', assignmentId: assignment.id });
    made.push(assignment.id);
  }
  if (albumId) await albumMadeDrafts(ctx, albumId, made);
  const saidNext = !!intent.deadline?.said_next;
  return both ? showSet(ctx, made, saidNext, warning) : showDraft(ctx, made[0], saidNext, warning);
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
  const files = (await taskFiles(ctx.db, [a.id])).get(a.id) ?? [];

  const lines = [
    `📝 Draft for ${grant.className}${a.subject ? ` · ${a.subject}` : ''}`,
    '',
    a.title,
    a.instructions,
    ...(files.length ? [`📎 ${listNames(files.map((f) => f.name), 5)}`] : []),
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
  // "Both" sits beside the sections, for a teacher who takes this subject in each of them.
  const group = bothSections(ctx.p, a.subject);
  const withBoth = !!group && group.sections.some((s) => s.classId === a.class_id);
  if (tabs.length > 1) {
    buttons.push([
      ...tabs.map((t) => ({ text: `${t.classId === a.class_id ? '● ' : ''}${t.className}`, data: `sec:${a.id}:${t.classId}` })),
      ...(withBoth ? [{ text: group!.sections.length === 2 ? 'Both' : 'All of them', data: `sec:${a.id}:0` }] : []),
    ]);
  }
  buttons.push([{ text: `✅ Send to students (${picked.length ? `${picked.length} picked` : `all ${roster.length}`})`, data: `pub:${a.id}` }]);
  const edit = appUrl(ctx, `assignment=${a.id}`);
  buttons.push([
    { text: '📅 +1 day', data: `plus:${a.id}:1` },
    ...(saidNext ? [{ text: '📅 I meant a week later', data: `plus:${a.id}:7` }] : []),
    ...(edit ? [{ text: '✏️ Edit', webApp: edit }] : []),
    { text: '✖ Discard', data: `disc:${a.id}` },
  ]);
  buttons.push([{ text: '📎 Add file', data: `addfile:${a.id}` }, ...(files.length ? [{ text: '🗑 Remove files', data: `nofile:${a.id}` }] : [])]);
  if (picked.length) buttons.push([{ text: '👥 Whole class instead', data: `who:${a.id}:0` }]);
  if (choosable) {
    const names = buttonNames(roster);
    const chips = roster.map((r, i) => ({ text: `${targets.includes(r.id) ? '✓ ' : ''}${names[i]}`, data: `who:${a.id}:${r.id}` }));
    for (let i = 0; i < chips.length; i += 3) buttons.push(chips.slice(i, i + 3));
  }
  return present(ctx, lines.join('\n'), buttons, redraw);
}

/** `redraw` updates the card that was tapped, so a tick or a tab does not pile up new messages. */
async function present(ctx: Ctx, text: string, buttons: Button[][], redraw: boolean) {
  if (redraw && ctx.tapped) {
    try {
      return await editMessage(ctx.env, ctx.chatId, ctx.tapped, text, buttons);
    } catch {
      // The old card could not be changed: send a fresh one instead.
    }
  }
  return say(ctx, text, buttons);
}

const nameOf = (ctx: Ctx, classId: number) => ctx.p.teaching.find((t) => t.classId === classId)?.className ?? '';
const byClass = (ctx: Ctx) => (x: { class_id: number }, y: { class_id: number }) => nameOf(ctx, x.class_id).localeCompare(nameOf(ctx, y.class_id));

/**
 * Drafts that go out together, on one card: a task for each section, to the whole of each. They
 * stay separate tasks (own students, own replies, own reminders); only the sending is shared.
 */
export async function showSet(ctx: Ctx, ids: number[], saidNext = false, warning?: string, redraw = false) {
  const open: NonNullable<Awaited<ReturnType<typeof getAssignment>>>[] = [];
  for (const id of ids) {
    const a = await getAssignment(ctx.db, id);
    if (a?.status === 'draft') open.push(a);
  }
  if (!open.length) return say(ctx, 'That draft is no longer open.');
  // One section left (the other was put away): it is an ordinary draft again.
  if (open.length === 1) return showDraft(ctx, open[0].id, saidNext, warning, redraw);
  open.sort(byClass(ctx));

  const first = open[0];
  const tz = ctx.p.teaching.find((t) => t.classId === first.class_id)!.timezone;
  const names = open.map((a) => nameOf(ctx, a.class_id));
  const idList = open.map((a) => a.id).join(',');
  const rosters: Awaited<ReturnType<typeof classRoster>>[] = [];
  for (const a of open) rosters.push(await classRoster(ctx, a.class_id));
  const total = rosters.reduce((n, r) => n + r.length, 0);
  const notJoined = rosters.flat().filter((r) => r.user_id == null).length;

  const files = (await taskFiles(ctx.db, [first.id])).get(first.id) ?? [];
  const lines = [
    `📝 Draft for ${names.join(' + ')}${first.subject ? ` · ${first.subject}` : ''}`,
    '',
    first.title,
    first.instructions,
    ...(files.length ? [`📎 ${listNames(files.map((f) => f.name), 5)}`] : []),
    '',
    `⏰ Due ${formatWhen(first.due_at, tz)}`,
    `👥 ${names.map((n, i) => `${n} (${rosters[i].length})`).join(' + ')}, whole classes${notJoined ? ` — ${notJoined} not joined yet` : ''}`,
    'Each section gets a task of its own, tracked apart.',
  ];
  for (const [i, a] of open.entries()) {
    const clash = await sameDayWorkload(ctx.db, a.class_id, a.due_at, tz, a.id);
    if (clash.length) lines.push(`⚠️ ${names[i]} already has ${clash.length} other task${clash.length > 1 ? 's' : ''} due that day: ${clash.map((c) => `${c.title}${c.teacher ? ` (${c.teacher})` : ''}`).join(', ')}`);
  }
  if (warning) lines.push(warning);

  const joined = names.length === 2 ? names.join(' and ') : names.join(', ');
  const buttons: Button[][] = [
    [
      ...open.map((a) => ({ text: nameOf(ctx, a.class_id), data: `secs:${idList}:${a.class_id}` })),
      { text: `● ${names.length === 2 ? 'Both' : 'All of them'}`, data: `secs:${idList}:0` },
    ],
    [{ text: `✅ Send to ${joined} (${total})`, data: `pubs:${idList}` }],
    [
      { text: '📅 +1 day', data: `pluss:${idList}:1` },
      ...(saidNext ? [{ text: '📅 I meant a week later', data: `pluss:${idList}:7` }] : []),
      { text: '✖ Discard', data: `discs:${idList}` },
    ],
    [{ text: '📎 Add file', data: `addfile:${idList}` }, ...(files.length ? [{ text: '🗑 Remove files', data: `nofile:${idList}` }] : [])],
  ];
  return present(ctx, lines.join('\n'), buttons, redraw);
}

/** The drafts of a set, once they are known to be this teacher's and to belong together. */
async function loadSet(ctx: Ctx, ids: number[]) {
  await requireTaskSet(ctx.db, ctx.p, ids);
  const rows: NonNullable<Awaited<ReturnType<typeof getAssignment>>>[] = [];
  for (const id of ids) rows.push((await getAssignment(ctx.db, id))!);
  return rows.sort(byClass(ctx));
}

export async function publishSet(ctx: Ctx, ids: number[]) {
  const rows = await loadSet(ctx, ids);
  // A section was put away since this card was drawn: send nothing from an old card.
  if (rows.some((r) => r.status === 'cancelled')) return say(ctx, 'That draft was changed. Please use the newest card.');
  const sent: { name: string; recipients: number }[] = [];
  const unlinked: string[] = [];
  for (const r of rows) {
    const res = await publishAssignment(ctx.db, r.id, ctx.p.user.id);
    if (res.status !== 'published') continue;
    sent.push({ name: nameOf(ctx, r.class_id), recipients: res.recipients });
    unlinked.push(...res.unlinked);
  }
  if (!sent.length) return say(ctx, 'Already sent ✅');
  const total = sent.reduce((n, s) => n + s.recipients, 0);
  const missing = unlinked.length ? `\nNot joined yet: ${listNames(unlinked)} (the school coordinator sends their invites).` : '';
  return say(
    ctx,
    `✅ Assigned to ${total} students: ${sent.map((s) => `${s.name} ${s.recipients}`).join(', ')}.${missing}${await quietNote(ctx)}`,
    rows.map((r) => openApp(appUrl(ctx, `assignment=${r.id}`), `Track ${nameOf(ctx, r.class_id)}`)),
  );
}

export async function moveSet(ctx: Ctx, ids: number[], days: number) {
  const rows = await loadSet(ctx, ids);
  for (const r of rows) await run(ctx.db, `UPDATE assignments SET due_at = ? WHERE id = ? AND status = 'draft'`, addDays(r.due_at, days), r.id);
  return showSet(ctx, ids, false, undefined, true);
}

export async function discardSet(ctx: Ctx, ids: number[]) {
  const rows = await loadSet(ctx, ids);
  let put = 0;
  for (const r of rows) put += await run(ctx.db, `UPDATE assignments SET status = 'cancelled' WHERE id = ? AND status = 'draft'`, r.id);
  if (!put) return say(ctx, 'That draft is no longer open.');
  return say(ctx, rows.some((r) => r.status === 'published') ? 'Discarded what was not sent. One section already had it.' : 'Discarded. Nothing was sent.');
}

/** A tab on a set card. A section keeps its draft and puts the other away; 0 is Both, which is showing. */
export async function splitSet(ctx: Ctx, ids: number[], classId: number) {
  const rows = await loadSet(ctx, ids);
  if (classId === 0) return;
  const keep = rows.find((r) => r.class_id === classId);
  if (!keep) return deny(ctx.db, ctx.p, `class ${classId}`);
  for (const r of rows) if (r.id !== keep.id) await run(ctx.db, `UPDATE assignments SET status = 'cancelled' WHERE id = ? AND status = 'draft'`, r.id);
  return showDraft(ctx, keep.id, false, undefined, true);
}

/** "Both" on a single draft: the same task is made for the other section, and the two share one card. */
async function joinSections(ctx: Ctx, a: NonNullable<Awaited<ReturnType<typeof getAssignment>>>) {
  const group = bothSections(ctx.p, a.subject);
  if (!group || !group.sections.some((s) => s.classId === a.class_id)) return deny(ctx.db, ctx.p, `both sections for assignment ${a.id}`);
  const ids = [a.id];
  for (const s of group.sections) {
    if (s.classId === a.class_id) continue;
    const { assignment: twin } = await createDraft(ctx.db, {
      schoolId: s.schoolId, classId: s.classId, teacherId: ctx.p.user.id, subject: a.subject, title: a.title,
      instructions: a.instructions, dueAt: a.due_at, targetIds: null, sourceKey: `${a.source_key}:with:${s.classId}`,
    });
    if (twin.status === 'cancelled') {
      // Asked for before and put away: the same row is brought back with what the draft says now.
      await run(
        ctx.db,
        `UPDATE assignments SET status = 'draft', cancelled_at = NULL, title = ?, instructions = ?, due_at = ?, subject = ?, teacher_id = ?, target_ids = NULL
          WHERE id = ? AND status = 'cancelled'`,
        a.title, a.instructions, a.due_at, a.subject, ctx.p.user.id, twin.id,
      );
    } else if (twin.status !== 'draft') {
      return say(ctx, `${s.className} already has this task.`);
    }
    await copyTaskFiles(ctx.db, a.id, twin.id);
    ids.push(twin.id);
  }
  // Whole sections: any names ticked on this one are dropped, as when a draft moves section.
  await run(ctx.db, `UPDATE assignments SET target_ids = NULL WHERE id = ? AND status = 'draft'`, a.id);
  return showSet(ctx, ids, false, undefined, true);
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

/** Moves a draft to the teacher's other section (it stays one task for one section), or 0 for Both. */
export async function switchSection(ctx: Ctx, assignmentId: number, classId: number) {
  const a = await openDraft(ctx, assignmentId);
  if (!a) return say(ctx, 'That one is already sent.');
  if (classId === 0) return joinSections(ctx, a);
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
  const missing = r.unlinked.length ? `\nNot joined yet: ${listNames(r.unlinked)} (the school coordinator sends their invites).` : '';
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
  const scope = await requireTeacherWork(ctx.db, ctx.p, pending.workId);
  // The files sent since "Give feedback" was tapped go with it.
  const files = await trayUploads(ctx.db, ctx.p.user.id, ctx.now);
  if (!pending.text && !files.length) return say(ctx, 'Type your feedback or send a file first.');
  const r = await giveFeedback(ctx.db, { workId: pending.workId, teacherId: ctx.p.user.id, text: pending.text, decision, sourceKey: pending.key, files: files.length });
  if (r !== 'not_allowed') await sendWorkFiles(ctx.db, scope, 'feedback', await attach(ctx.db, files, { purpose: 'feedback', workId: scope.id, ref: pending.key }));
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
  const group = bothSections(ctx.p);
  const both = group ? `\n• “${group.sections.map((s) => s.className).join(' and ')}: learn the poem by Friday” gives each section a task` : '';
  return say(
    ctx,
    `Tell me things like:\n• ${teacherExample(ctx.p.teaching[0]?.className)}${both}\n• “Lab report is due Monday not Friday”\n• “Cancel the lab report”\n• “Who is at risk this week?”\n• A photo or file sent with the task as its caption goes to the students with it\n\nCommands: /today /new /app /switch`,
    [openApp(ctx.publicUrl)],
  );
}

/** "Add file" on a draft (or both drafts of a set): the next photos or files go onto it. */
export async function askForFile(ctx: Ctx, ids: number[]) {
  const open: number[] = [];
  for (const id of ids) if (await openDraft(ctx, id)) open.push(id);
  if (!open.length) return say(ctx, 'That one is already sent. To add a file to a sent task, open it in the app.');
  await setState(ctx, 'draft_files', { ids: open });
  return say(ctx, 'Send the photo or file now (up to 5). It is added to the draft.', [[{ text: '✖ Cancel', data: 'nvm' }]]);
}

export async function dropFiles(ctx: Ctx, ids: number[]) {
  for (const id of ids) if (await openDraft(ctx, id)) await removeDraftFiles(ctx.db, id);
  return say(ctx, 'Took the files off the draft. Nothing else changed.');
}
