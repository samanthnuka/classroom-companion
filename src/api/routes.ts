// Mini App API. Identity comes only from validated initData; every route then checks
// that this person may touch the class, student or piece of work named in the request.

import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { demoMode, type Env } from '../env';
import { getSetting, many, marks, nowIso, one, run } from '../lib/db';
import { log, record, recordOnce } from '../lib/log';
import { formatWhen, fromLocalInput, inQuietHours, isDayFrom, localDayKey, toLocalInput } from '../lib/time';
import {
  AccessDenied, asChosen, asTeacher, bothSections, deny, loadPrincipal, ownsStudent, requireCoordinatedClass,
  requireCoordinatedCoverRequest, requireCoordinatedInvite, requireCoordinatedRecord, requireCoordinatedStudent, requireCoordinatedTeacher,
  requireCoordinator, requireCoverRequestFor, requireAttachment, requireOwnWork, requireTeacherAssignment, requireTeacherClass, requireTeacherOfStudent, requireTeacherWork, requireUploads, managedFilter,
  teacherSeenByCoordinator,
  manages, teachingClassIds, coordinates, teacherNameSql, type Principal, type StaffRow, type StudentProfile, type UserRow,
} from '../domain/access';
import { attach, MAX_BYTES, MAX_FILES, queueTaskFiles, receiveUpload, sendWorkFiles, taskFiles, UploadRefused, workFiles } from '../domain/attachments';
import {
  activateStudent, activateTeacher, addTeacher, cancelInvite, deleteStudent, deleteTeacher, inactivateStudent, inactivateTeacher,
  INACTIVE_PREFIX, loadInactiveTeacher, loadTeacher, peopleOverview, renameCoordinator, renameStudent, renameTeacher, replaceTeacher, transferStudent, type InactiveRecord,
} from '../domain/admin';
import {
  coordinatorAlerts, coordinatorScope, markLooked, studentAlerts, studentScope, studentSubjects, teacherAlerts, teacherScope,
} from '../domain/alerts';
import { acceptCover, declineCover, endCover, pendingFor, requestCover, withdrawCover } from '../domain/covers';
import { isCatchUp, studentHistory } from '../domain/transfer';
import {
  classTiles, schoolScope, schoolStudents, stateCounts, studentActivity, studentRecord, studentTasks, unjoined, withAttention, withUnjoined, type RecordView,
} from '../domain/records';
import { teacherTiles } from '../domain/teachers';
import { cancelAssignment, createDraft, getAssignment, publishAssignment, sameDayWorkload, updateAssignment } from '../domain/assignments';
import { setTopic, TOPIC_MAX, topicsOf } from '../domain/topics';
import { addStudents, createClass, createInvite, moveStudent, reinviteStudent } from '../domain/onboarding';
import { runReminders } from '../domain/reminders';
import { classOverview } from '../domain/school';
import { feedbackShown, feedbackUntil, isOpen, isOverdue, OPEN_STATUSES, statusText, studentStatusText, type WorkStatus } from '../domain/status';
import { buildTriage, triageOf } from '../domain/triage';
import { acknowledge, addPages, addSubmission, giveFeedback, getWork, markSeen, receivedInClass, reportBlocked, reportProgress, sendTeacherNote, type SubmitResult } from '../domain/work';
import { CASES, runCase } from '../llm/golden';
import { writeReminder } from '../llm/understand';
import { ASAP, enqueue, flushOutbox, REQUEST_SEND_BATCH } from '../messaging/outbox';
import { downloadFile } from '../telegram/api';
import { DEMO_JUMPS, describeRun } from '../telegram/demo';
import { validateInitData } from './auth';
import { dashboardLink, issue, SESSION_COOKIE, SESSION_SECONDS, verify } from './session';

type App = { Bindings: Env; Variables: { p: Principal; full: Principal; via: 'telegram' | 'browser' } };
export const api = new Hono<App>();

/** The address the bot was set up with, the same one its own buttons use. */
const originOf = async (c: { env: Env; req: { url: string } }) =>
  c.env.PUBLIC_URL?.replace(/\/+$/, '') || (await getSetting(c.env.DB, 'public_url')) || new URL(c.req.url).origin;

// The two ways into a browser tab. They come before the sign-in check because they are how a browser gets signed in.
api.post('/session', async (c) => {
  const { link } = await body(c, z.object({ link: z.string().max(600) }));
  const retry = 'Open the app in Telegram, or send /dashboard to the bot, for a new link.';
  const claims = await verify(c.env.TELEGRAM_BOT_TOKEN, link, 'link');
  if (!claims) return c.json({ error: `This link has expired. ${retry}` }, 401);
  const user = await one<UserRow>(c.env.DB, 'SELECT * FROM users WHERE tg_id = ?', claims.u);
  if (!user) return c.json({ error: `This link is not valid. ${retry}` }, 401);
  // A link works once: the first person to trade it wins, and nobody can trade it again.
  if (!(await run(c.env.DB, `INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, `link:${claims.n}`, nowIso()))) {
    return c.json({ error: `This link was already used. ${retry}` }, 401);
  }
  const { token } = await issue(c.env.TELEGRAM_BOT_TOKEN, 'session', claims.u, SESSION_SECONDS);
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: true, sameSite: 'Strict', path: '/api', maxAge: SESSION_SECONDS });
  log('browser_session_started', { userId: user.id });
  return c.json({ ok: true });
});
api.post('/session/end', (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: '/api', secure: true });
  return c.json({ ok: true });
});

api.use('*', async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const tgUser = await validateInitData(header.startsWith('tma ') ? header.slice(4) : '', c.env.TELEGRAM_BOT_TOKEN);
  let user: UserRow | null = null;
  let via: 'telegram' | 'browser' = 'telegram';
  if (tgUser) {
    const name = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || null;
    // In a private chat the chat id equals the user id.
    await run(c.env.DB, `INSERT OR IGNORE INTO users (tg_id, chat_id, tg_name, tg_username, created_at) VALUES (?,?,?,?,?)`,
      tgUser.id, tgUser.id, name, tgUser.username ?? null, nowIso());
    user = await one<UserRow>(c.env.DB, 'SELECT * FROM users WHERE tg_id = ?', tgUser.id);
  } else {
    const session = await verify(c.env.TELEGRAM_BOT_TOKEN, getCookie(c, SESSION_COOKIE), 'session');
    if (session) {
      // A cookie goes along with any request a web page makes, so a change must carry a header only our own page can add.
      if (c.req.method !== 'GET' && c.req.header('x-requested-with') !== 'classroom-companion') return c.json({ error: 'Not allowed.' }, 403);
      user = await one<UserRow>(c.env.DB, 'SELECT * FROM users WHERE tg_id = ?', session.u);
      via = 'browser';
    }
  }
  if (!user) return c.json({ error: 'Please open this from inside Telegram, or send /dashboard to the bot. (Sign-in missing or expired.)' }, 401);

  const full = await loadPrincipal(c.env.DB, user);
  // The app says which teacher it is showing ("*" is all of them, whatever the chat is set to).
  // Without it, the chat's /switch decides. A name only narrows what this person already has.
  const shown = c.req.header('x-teacher');
  c.set('full', full);
  c.set('via', via);
  c.set('p', shown == null ? asChosen(full) : shown === '*' ? full : asTeacher(full, decodeName(shown)));
  await next();
  if (c.req.method !== 'GET') await flushOutbox(c.env, new Date(), REQUEST_SEND_BATCH);
});

/** From inside Telegram only: a link that opens the dashboard, already signed in, in the browser. */
api.post('/browser-link', async (c) => {
  if (c.get('via') !== 'telegram') return c.json({ error: 'Ask for this from inside Telegram.' }, 403);
  return c.json({ url: await dashboardLink(c.env.TELEGRAM_BOT_TOKEN, await originOf(c), c.get('p').user.tg_id) });
});

/** A name from a header, which carries only plain characters: the app sends it URL-encoded. */
function decodeName(raw: string) {
  try { return decodeURIComponent(raw); } catch { return ''; }
}

class BadRequest extends Error {}

api.onError((err, c) => {
  if (err instanceof AccessDenied) return c.json({ error: 'Not found.' }, 404);
  if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
  if (err instanceof UploadRefused) return c.json({ error: err.message }, err.status as 400);
  if (err instanceof z.ZodError) return c.json({ error: err.issues[0]?.message ?? 'Check the form and try again.' }, 400);
  console.log(JSON.stringify({ event: 'api_error', path: c.req.path, error: err.message }));
  return c.json({ error: 'Something went wrong. Please try again.' }, 500);
});

const idParam = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new BadRequest('Bad id');
  return n;
};
async function body<T extends z.ZodType>(c: { req: { json: () => Promise<unknown> } }, schema: T): Promise<z.output<T>> {
  return schema.parse(await c.req.json().catch(() => ({})));
}
const requestId = z.string().min(8).max(64);
/** A calendar day as an input sends it (YYYY-MM-DD), or nothing. */
const dayText = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a day.').optional();
/** A last day, or the day someone is expected back: a real day from today in the school's own calendar, within a year. Null when none was given. */
function checkedDay(day: string | undefined, tz: string | undefined, label: string): string | null {
  if (!day) return null;
  const today = localDayKey(new Date(), tz);
  if (!isDayFrom(day, today) || day > localDayKey(new Date(Date.now() + 366 * 86_400_000), tz)) refuse(`${label} has to be a day from today on, within a year.`);
  return day;
}
const text = (max: number) => z.string().trim().min(1, 'This cannot be empty.').max(max);
/** Words are optional where a file can say it instead. */
const maybeText = (max: number) => z.string().trim().max(max).default('');
/** Ids of files the person uploaded first (POST /uploads). Never required. */
const fileIds = z.array(z.number().int().positive()).max(MAX_FILES).optional();

/** Looks the bot's name up once per request, not once per student. */
const inviteLinker = async (db: D1Database) => {
  const bot = await getSetting(db, 'bot_username');
  return (code: string) => (bot ? `https://t.me/${bot}?start=${code}` : code);
};

api.get('/me', (c) => {
  // The whole account, not the part one view shows: the role list is built from this.
  const p = c.get('full');
  // One entry per class, naming every subject this account takes there.
  const subjects = (classId: number) => [...new Set(p.teaching.filter((t) => t.classId === classId).map((t) => t.subject).filter(Boolean))].join(', ') || null;
  const classes = new Map(p.teaching.map((t) => [t.classId, { classId: t.classId, className: t.className, schoolName: t.schoolName, subject: subjects(t.classId), name: t.displayName, timezone: t.timezone }]));
  // One entry per teacher on this account, for the "Teacher: <name>" choices.
  const names = [...new Set(p.teaching.map((t) => t.displayName))].sort((a, b) => a.localeCompare(b));
  const teachers = names.map((name) => {
    const own = p.teaching.filter((t) => t.displayName === name);
    // Both: this teacher takes one subject in two sections, so one message may make a task for each.
    const both = bothSections(asTeacher(p, name), null);
    return {
      name,
      subjects: [...new Set(own.map((t) => t.subject).filter(Boolean))].join(', ') || null,
      classes: [...new Map(own.map((t) => [t.classId, { classId: t.classId, className: t.className }])).values()].sort((x, y) => x.className.localeCompare(y.className)),
      both: both ? { subject: both.subject, classIds: both.sections.map((s) => s.classId) } : null,
    };
  });
  return c.json({
    demo: demoMode(c.env),
    via: c.get('via'),
    telegramName: p.user.tg_name,
    coordinator: p.coordinatorOf.map(({ schoolId, schoolName }) => ({ schoolId, schoolName })),
    teacher: [...classes.values()],
    teachers,
    // No section: made inactive, or transferred. They can still open the app, and are told why it is empty.
    students: p.students.map(({ studentId, name, className, schoolName, classId }) => ({ studentId, name, className, schoolName, inactive: classId == null })),
    actingAs: p.user.acting_as,
  });
});

// ================================ teacher ================================

/**
 * The teacher a read is for: whoever is signed in, as the app is showing them, or, for the coordinator of their
 * school, one of its teachers (`?as=<staff id>`), seen exactly as that teacher sees their own screens. Reads only.
 */
async function teacherOf(c: Context<App>): Promise<{ p: Principal; by: 'teacher' | 'coordinator' }> {
  const as = c.req.query('as');
  if (as == null) return { p: c.get('p'), by: 'teacher' };
  const { teacher } = await teacherSeenByCoordinator(c.env.DB, c.get('p'), idParam(as));
  return { p: teacher, by: 'coordinator' };
}

/** `?class=` narrows a list to one section. A class that is not theirs matches nothing. */
const inSection = (c: Context<App>, all: Principal): Principal => {
  const only = Number(c.req.query('class'));
  return only ? { ...all, teaching: all.teaching.filter((t) => t.classId === only) } : all;
};

api.get('/teacher/today', async (c) => {
  const { p: all, by } = await teacherOf(c);
  const p = inSection(c, all);
  // The success measure for the morning list: which teachers open it, on which days. Not counted when a number's list is
  // opened (`peek`), nor when the coordinator looks at a teacher's screen.
  if (by === 'teacher' && !c.req.query('peek') && p.teaching.length) await record(c.env.DB, { type: 'triage_viewed', actorUserId: p.user.id, schoolId: p.teaching[0].schoolId, detail: 'app' });
  const [triage, notJoined] = await Promise.all([buildTriage(c.env.DB, p), unjoined(c.env.DB, teachingClassIds(p))]);
  return c.json(withUnjoined(triage, notJoined));
});

api.get('/teacher/assignments', async (c) => {
  const p = c.get('p');
  if (!p.teaching.length) return c.json({ assignments: [] });
  const mine = managedFilter(p);
  const rows = await many<any>(
    c.env.DB,
    `SELECT a.id, a.title, a.subject, a.due_at, a.status, c.name AS class_name,
            COUNT(w.id) AS total,
            SUM(w.status = 'submitted') AS submitted,
            SUM(w.status = 'completed') AS completed,
            SUM(w.status = 'blocked') AS blocked,
            SUM(w.status = 'assigned' AND w.flag IS NULL AND s.user_id IS NOT NULL) AS silent,
            SUM(w.status = 'assigned' AND s.user_id IS NULL) AS notJoined,
            SUM(w.status = 'assigned' AND w.flag IS NOT NULL) AS replied,
            SUM(w.status IN ('acknowledged','in_progress','needs_revision')) AS active
       FROM assignments a JOIN classes c ON c.id = a.class_id LEFT JOIN work w ON w.assignment_id = a.id
       LEFT JOIN students s ON s.id = w.student_id
      WHERE ${mine.sql} AND a.status <> 'cancelled'
      GROUP BY a.id ORDER BY (a.status = 'draft') DESC, a.due_at DESC LIMIT 40`,
    ...mine.params,
  );
  const tz = p.teaching[0].timezone;
  return c.json({ assignments: rows.map((r) => ({ ...r, due: formatWhen(r.due_at, tz), past: r.due_at < nowIso() })) });
});

api.get('/teacher/assignments/:id', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const { id, class_id } = await requireTeacherAssignment(db, p, idParam(c.req.param('id')));
  const a = (await getAssignment(db, id))!;
  const grant = p.teaching.find((t) => t.classId === class_id)!;
  const work = await many<any>(
    db,
    `SELECT w.*, s.name, s.user_id FROM work w JOIN students s ON s.id = w.student_id WHERE w.assignment_id = ? ORDER BY s.name`, id,
  );
  const submissions = await many<any>(
    db, `SELECT sub.id, sub.work_id, sub.kind, sub.text, sub.mime, sub.file_name, sub.file_id IS NOT NULL AS has_file, sub.created_at
           FROM submissions sub JOIN work w ON w.id = sub.work_id WHERE w.assignment_id = ? ORDER BY sub.id`, id,
  );
  const feedback = await many<any>(
    db, `SELECT f.work_id, f.source_key, f.text, f.decision, f.created_at FROM feedback f JOIN work w ON w.id = f.work_id WHERE w.assignment_id = ? ORDER BY f.id`, id,
  );
  const onFeedback = await workFiles(db, feedback.map((f) => f.work_id), 'feedback'); // what the teacher attached to it
  const when = (v: string | null) => (v ? formatWhen(v, grant.timezone) : null);
  return c.json({
    assignment: {
      id: a.id, classId: a.class_id, className: grant.className, subject: a.subject, title: a.title, instructions: a.instructions,
      status: a.status, due: when(a.due_at), dueLocal: toLocalInput(a.due_at, grant.timezone),
      topic: (await topicsOf(db, [id])).get(id) ?? '',
      files: (await taskFiles(db, [id])).get(id) ?? [],
    },
    work: work.map((w) => ({
      workId: w.id, name: w.name, linked: w.user_id != null, status: w.status, statusLabel: statusText(w.status as WorkStatus, w.flag, w.note),
      overdue: isOverdue(w.status, a.due_at), delivered: !!w.delivered_at, seen: !!w.seen_at, note: w.note, flag: w.flag,
      late: !!w.submitted_at && w.submitted_at > a.due_at && ['submitted', 'completed', 'needs_revision'].includes(w.status),
      submissions: submissions.filter((s) => s.work_id === w.id).map((s) => ({ id: s.id, kind: s.kind, text: s.text, mime: s.mime, fileName: s.file_name, hasFile: !!s.has_file, at: when(s.created_at) })),
      feedback: feedback.filter((f) => f.work_id === w.id).map((f) => ({ text: f.text, decision: f.decision, at: when(f.created_at), files: onFeedback.get(`${w.id}|${f.source_key}`) ?? [] })),
    })),
  });
});

const dueFrom = (local: string, tz: string) => {
  const d = fromLocalInput(local, tz);
  if (!d) throw new BadRequest('Pick a due date and time.');
  if (d.getTime() <= Date.now()) throw new BadRequest('The due time must be in the future.');
  return d.toISOString();
};

api.get('/teacher/workload', async (c) => {
  const p = c.get('p');
  const cls = await requireTeacherClass(c.env.DB, p, idParam(c.req.query('classId') ?? ''));
  const tz = p.teaching.find((t) => t.classId === cls.id)!.timezone;
  const due = fromLocalInput(c.req.query('due') ?? '', tz);
  if (!due) return c.json({ clashes: [] });
  const clashes = await sameDayWorkload(c.env.DB, cls.id, due.toISOString(), tz, Number(c.req.query('exclude') ?? 0));
  return c.json({ clashes: clashes.map((x) => ({ title: x.title, teacher: x.teacher })) });
});

/** The deterministic path: works with no language model at all. */
api.post('/teacher/assignments', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const input = await body(c, z.object({
    classId: z.number().int().optional(), classIds: z.array(z.number().int()).length(2).optional(),
    title: text(120), instructions: text(1500), dueLocal: z.string(), topic: z.string().trim().max(TOPIC_MAX).optional(),
    studentIds: z.array(z.number().int()).max(60).optional(), attachmentIds: fileIds, requestId,
  }));
  if ((input.classId == null) === (input.classIds == null)) throw new BadRequest('Choose a class.');
  // Files are optional; when there are some they must be this person's own uploads (checked before anything is made).
  const uploads = await requireUploads(db, p, input.attachmentIds);

  // Both: one teacher who takes this subject in two sections. Each section still gets a task of its
  // own, to the whole class, so replies, reminders and progress stay apart.
  if (input.classIds) {
    const group = bothSections(p, null);
    const asked = new Set(input.classIds);
    if (!group || asked.size !== group.sections.length || !group.sections.every((g) => asked.has(g.classId))) await deny(db, p, `both sections ${input.classIds.join(',')}`);
    if (input.studentIds?.length) throw new BadRequest('Both sections go to the whole of each class. Choose one section to pick students.');
    const made = [];
    for (const g of group!.sections) {
      const cls = await requireTeacherClass(db, p, g.classId);
      const { assignment } = await createDraft(db, {
        schoolId: cls.school_id, classId: cls.id, teacherId: p.user.id, subject: group!.subject, title: input.title,
        instructions: input.instructions, dueAt: dueFrom(input.dueLocal, g.timezone), targetIds: null, sourceKey: `app:${p.user.id}:${input.requestId}:${cls.id}`,
      });
      await attach(db, uploads, { purpose: 'task', assignmentId: assignment.id });
      await setTopic(db, assignment.id, input.topic);
      made.push({ assignmentId: assignment.id, className: g.className, ...(await publishAssignment(db, assignment.id, p.user.id)) });
    }
    return c.json({
      assignmentId: made[0].assignmentId, assignmentIds: made.map((m) => m.assignmentId),
      status: made.every((m) => m.status === 'already') ? 'already' : 'published',
      recipients: made.reduce((n, m) => n + m.recipients, 0), unlinked: made.flatMap((m) => m.unlinked),
      sections: made.map((m) => ({ assignmentId: m.assignmentId, className: m.className, recipients: m.recipients })),
    });
  }

  const cls = await requireTeacherClass(db, p, input.classId!);
  // The subject is the teacher's. If this view holds two teachers of the class, nobody has chosen one.
  if (new Set(p.teaching.filter((t) => t.classId === cls.id).map((t) => t.displayName)).size > 1) {
    throw new BadRequest('More than one of your teachers takes this class. Choose the teacher at the top first.');
  }
  const grant = p.teaching.find((t) => t.classId === cls.id)!;

  let targetIds: number[] | null = null;
  if (input.studentIds?.length) {
    const inClass = await many<{ student_id: number }>(db, `SELECT student_id FROM enrolments WHERE class_id = ? AND active = 1`, cls.id);
    const allowed = new Set(inClass.map((r) => r.student_id));
    if (!input.studentIds.every((s) => allowed.has(s))) await deny(db, p, `target students outside class ${cls.id}`);
    targetIds = input.studentIds.length === allowed.size ? null : input.studentIds;
  }
  const { assignment } = await createDraft(db, {
    schoolId: cls.school_id, classId: cls.id, teacherId: p.user.id, subject: grant.subject, title: input.title,
    instructions: input.instructions, dueAt: dueFrom(input.dueLocal, grant.timezone), targetIds, sourceKey: `app:${p.user.id}:${input.requestId}`,
  });
  await attach(db, uploads, { purpose: 'task', assignmentId: assignment.id });
  await setTopic(db, assignment.id, input.topic);
  const result = await publishAssignment(db, assignment.id, p.user.id);
  return c.json({ assignmentId: assignment.id, ...result });
});

/**
 * Edit a task from the app: its title, instructions, due time or topic. Students who already have it are told what changed
 * (see `updateAssignment`). The form sends the due time as it was, so only a different one has to be in the future.
 */
api.patch('/teacher/assignments/:id', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const { id, class_id } = await requireTeacherAssignment(db, p, idParam(c.req.param('id')));
  const grant = p.teaching.find((t) => t.classId === class_id)!;
  const input = await body(c, z.object({
    title: text(120).optional(), instructions: text(1500).optional(), dueLocal: z.string().optional(), topic: z.string().trim().max(TOPIC_MAX).optional(),
  }));
  const a = (await getAssignment(db, id))!;
  const asked = input.dueLocal ? fromLocalInput(input.dueLocal, grant.timezone) : null;
  const dueAt = asked && asked.toISOString() !== a.due_at ? dueFrom(input.dueLocal!, grant.timezone) : undefined;
  const r = await updateAssignment(db, id, { title: input.title, instructions: input.instructions, dueAt }, p.user.id);
  let topicChanged = false;
  if (input.topic !== undefined && a.status !== 'cancelled') {
    topicChanged = ((await topicsOf(db, [id])).get(id) ?? '') !== input.topic.replace(/\s+/g, ' ');
    if (topicChanged) await setTopic(db, id, input.topic);
  }
  // `told`: students who already had it were messaged (a topic is for teachers, so changing only that tells nobody).
  return c.json({ changed: r.changed || topicChanged, told: r.changed });
});

/** A file added to a task that is already out goes to the students who have it. */
api.post('/teacher/assignments/:id/files', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const { id } = await requireTeacherAssignment(db, p, idParam(c.req.param('id')));
  const input = await body(c, z.object({ attachmentIds: z.array(z.number().int().positive()).min(1, 'Choose a file.').max(MAX_FILES) }));
  const a = (await getAssignment(db, id))!;
  if (a.status === 'cancelled') throw new BadRequest('This task was cancelled.');
  const uploads = await requireUploads(db, p, input.attachmentIds);
  const have = (await taskFiles(db, [id])).get(id)?.length ?? 0;
  if (have + uploads.length > MAX_FILES) throw new BadRequest(`A task can have up to ${MAX_FILES} files.`);
  await attach(db, uploads, { purpose: 'task', assignmentId: id });
  if (a.status === 'published') await queueTaskFiles(db, 'w.assignment_id = ?', id);
  return c.json({ files: (await taskFiles(db, [id])).get(id) ?? [] });
});
api.post('/teacher/assignments/:id/publish', async (c) => {
  const p = c.get('p');
  const { id } = await requireTeacherAssignment(c.env.DB, p, idParam(c.req.param('id')));
  return c.json(await publishAssignment(c.env.DB, id, p.user.id));
});

/** Every student in the sections this teacher takes, one tile each: their numbers in this teacher's subject, and where they stand on the morning list. */
api.get('/teacher/students', async (c) => {
  const db = c.env.DB;
  const p = inSection(c, (await teacherOf(c)).p);
  const ids = teachingClassIds(p);
  if (!ids.length) return c.json({ classes: [] });
  const [tiles, triage] = await Promise.all([classTiles(db, ids, managedFilter(p)), buildTriage(db, p)]);
  const shown = withAttention(tiles, triage);
  const sections = [...new Map(p.teaching.map((t) => [t.classId, t.className])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  return c.json({
    classes: sections.map(([classId, className]) => ({
      classId, className,
      subjects: [...new Set(p.teaching.filter((t) => t.classId === classId).map((t) => t.subject).filter(Boolean))],
      students: shown.filter((x) => x.classId === classId),
    })),
  });
});

/** A teacher reads a student's record only while that student is in a section they teach, and only the tasks they manage. */
async function teacherReads(c: Context<App>) {
  const db = c.env.DB;
  const { p } = await teacherOf(c);
  const student = await requireTeacherOfStudent(db, p, idParam(c.req.param('studentId') ?? ''));
  const view: RecordView = { by: 'teacher', scope: managedFilter(p), classIds: teachingClassIds(p), tz: p.teaching.find((t) => t.classId === student.class_id)!.timezone };
  return { db, student, view };
}

api.get('/teacher/students/:studentId/record', async (c) => {
  const { db, student, view } = await teacherReads(c);
  const out = await studentRecord(db, student.id, view, { link: await inviteLinker(db) });
  return out ? c.json(out) : deny(db, c.get('p'), `student ${student.id}`);
});

api.get('/teacher/students/:studentId/tasks', async (c) => {
  const { db, student, view } = await teacherReads(c);
  return c.json(await studentTasks(db, student.id, view, { offset: Number(c.req.query('offset')) || 0 }));
});

api.get('/teacher/students/:studentId/activity', async (c) => {
  const { db, student, view } = await teacherReads(c);
  return c.json(await studentActivity(db, student.id, view, { before: Number(c.req.query('before')) || null }));
});

/** What a student did in their earlier sections, in this teacher's subject: for a student who has moved in. */
api.get('/teacher/students/:studentId/history', async (c) => {
  const p = c.get('p');
  const student = await requireTeacherOfStudent(c.env.DB, p, idParam(c.req.param('studentId')));
  return c.json(await studentHistory(c.env.DB, p, student));
});

api.post('/teacher/assignments/:id/cancel', async (c) => {
  const p = c.get('p');
  const { id } = await requireTeacherAssignment(c.env.DB, p, idParam(c.req.param('id')));
  return c.json(await cancelAssignment(c.env.DB, id, p.user.id));
});

api.post('/teacher/work/:id/feedback', async (c) => {
  const p = c.get('p');
  const w = await requireTeacherWork(c.env.DB, p, idParam(c.req.param('id')));
  const input = await body(c, z.object({ text: maybeText(1500), decision: z.enum(['completed', 'needs_revision']), attachmentIds: fileIds, requestId }));
  const uploads = await requireUploads(c.env.DB, p, input.attachmentIds);
  if (!input.text && !uploads.length) throw new BadRequest('Write some feedback, or attach a file.');
  const key = `app:${p.user.id}:${input.requestId}`;
  const result = await giveFeedback(c.env.DB, { workId: w.id, teacherId: p.user.id, text: input.text, decision: input.decision, sourceKey: key, files: uploads.length });
  if (result === 'not_allowed') throw new BadRequest('There is no submission waiting for this decision.');
  // Behind the feedback message. Done again for a retried request, it changes nothing.
  await sendWorkFiles(c.env.DB, w, 'feedback', await attach(c.env.DB, uploads, { purpose: 'feedback', workId: w.id, ref: key }));
  return c.json({ result });
});

api.post('/teacher/work/:id/received', async (c) => {
  const p = c.get('p');
  const w = await requireTeacherWork(c.env.DB, p, idParam(c.req.param('id')));
  return c.json({ ok: await receivedInClass(c.env.DB, w.id, p.user.id) });
});

api.post('/teacher/work/:id/message', async (c) => {
  const p = c.get('p');
  const w = await requireTeacherWork(c.env.DB, p, idParam(c.req.param('id')));
  const input = await body(c, z.object({ text: maybeText(1500), attachmentIds: fileIds, requestId }));
  const uploads = await requireUploads(c.env.DB, p, input.attachmentIds);
  if (!input.text && !uploads.length) throw new BadRequest('Write a message, or attach a file.');
  const key = `app:${p.user.id}:${input.requestId}`;
  await sendTeacherNote(c.env.DB, (await getWork(c.env.DB, w.id))!, input.text, p.user.id, key, uploads.length);
  await sendWorkFiles(c.env.DB, w, 'note', await attach(c.env.DB, uploads, { purpose: 'note', workId: w.id, ref: key }));
  return c.json({ ok: true });
});

api.post('/teacher/work/:id/nudge', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const w = await requireTeacherWork(db, p, idParam(c.req.param('id')));
  if (!isOpen(w.status)) throw new BadRequest('Nothing to nudge: this is already submitted or closed.');
  const full = (await getWork(db, w.id))!;
  const student = (await one<{ user_id: number | null; name: string }>(db, 'SELECT user_id, name FROM students WHERE id = ?', w.student_id))!;
  if (student.user_id == null) throw new BadRequest(`${student.name} has not joined yet, so I cannot message them. Share their invite code.`);
  const wording = w.status === 'blocked' ? 'blocked' : w.status === 'needs_revision' ? 'revision' : w.status === 'assigned' ? 'silent' : 'due_soon';
  const a = (await getAssignment(db, w.assignment_id))!;
  const queued = await enqueue(db, {
    schoolId: w.school_id, kind: 'reminder', studentId: w.student_id, workId: w.id, assignmentId: w.assignment_id,
    payload: { reminderKind: 'manual', text: await writeReminder(c.env, wording, a.subject, full.title) },
    dedupeKey: `nudge:${w.id}:${new Date().toISOString().slice(0, 13)}`, // at most one an hour
  });
  const school = (await one<{ quiet_start: string; quiet_end: string; timezone: string }>(db, 'SELECT quiet_start, quiet_end, timezone FROM schools WHERE id = ?', w.school_id))!;
  const held = inQuietHours(new Date(), school.quiet_start, school.quiet_end, school.timezone);
  return c.json({ message: !queued ? 'Already nudged in the last hour.' : held ? `Quiet hours: it will go at ${school.quiet_end}.` : 'Nudge sent.' });
});

// A teacher is told who is in a section and who has joined. Invite codes and links are the coordinator's: they are not sent here.
api.get('/teacher/classes', async (c) => {
  const p = c.get('p');
  const out = [];
  for (const classId of teachingClassIds(p)) {
    const t = p.teaching.find((x) => x.classId === classId)!;
    out.push({ classId, className: t.className, students: await roster(c.env.DB, classId) });
  }
  return c.json({ classes: out });
});

api.get('/teacher/activity', async (c) => {
  const p = c.get('p');
  const ids = teachingClassIds(p);
  if (!ids.length) return c.json({ events: [] });
  const tz = p.teaching[0].timezone;
  const mine = managedFilter(p);
  const rows = await many<any>(
    c.env.DB,
    `SELECT e.type, e.detail, e.created_at, s.name AS student, a.title, cl.name AS class_name
       FROM events e
       LEFT JOIN students s ON s.id = e.student_id
       LEFT JOIN assignments a ON a.id = e.assignment_id
       LEFT JOIN classes cl ON cl.id = COALESCE(e.class_id, a.class_id)
      WHERE (${mine.sql} OR (e.assignment_id IS NULL AND e.class_id IN (${marks(ids.length)})))
        -- 'work_submitted' repeats 'submission_received', which says what arrived.
        AND e.type NOT IN ('access_denied','work_submitted')
      ORDER BY e.id DESC LIMIT 40`,
    ...mine.params, ...ids,
  );
  return c.json({ events: rows.map((r) => ({ type: r.type, detail: r.detail, student: r.student, title: r.title, className: r.class_name, at: formatWhen(r.created_at, tz) })) });
});

/** The students of a section and whether each has joined. With `link`, also the invite code and link of each who has not: only the coordinator asks for those. */
async function roster(db: D1Database, classId: number, link?: (code: string) => string) {
  const rows = await many<{ id: number; name: string; user_id: number | null; code: string | null }>(
    db,
    `SELECT s.id, s.name, s.user_id,
            ${link ? `(SELECT code FROM invites i WHERE i.student_id = s.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at DESC LIMIT 1)` : 'NULL'} AS code
       FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1
      WHERE e.class_id = ? ORDER BY s.name`,
    ...(link ? [nowIso()] : []), classId,
  );
  return rows.map((r) => ({
    studentId: r.id, name: r.name, linked: r.user_id != null,
    ...(link ? { code: r.user_id == null ? r.code : null, link: r.user_id == null && r.code ? link(r.code) : null } : {}),
  }));
}

// ---- roster management: the school coordinator only (a teacher has no add-student or invite controls) ----

api.post('/classes/:classId/students', async (c) => {
  const p = c.get('p');
  const cls = await requireCoordinatedClass(c.env.DB, p, idParam(c.req.param('classId')));
  const input = await body(c, z.object({ names: z.array(z.string().max(80)).min(1, 'Add at least one name.').max(60) }));
  const added = await addStudents(c.env.DB, cls.school_id, cls.id, input.names);
  await record(c.env.DB, { type: 'students_added', schoolId: cls.school_id, classId: cls.id, actorUserId: p.user.id, detail: `${added.length}` });
  const link = await inviteLinker(c.env.DB);
  return c.json({ added: added.map((a) => ({ name: a.name, code: a.code, link: link(a.code) })) });
});

api.post('/students/:id/reinvite', async (c) => {
  const p = c.get('p');
  const studentId = idParam(c.req.param('id'));
  const e = await one<{ class_id: number }>(c.env.DB, 'SELECT class_id FROM enrolments WHERE student_id = ? AND active = 1', studentId);
  if (!e) throw new AccessDenied('student');
  const cls = await requireCoordinatedClass(c.env.DB, p, e.class_id);
  const code = await reinviteStudent(c.env.DB, studentId);
  if (!code) throw new AccessDenied('student');
  await record(c.env.DB, { type: 'student_reinvited', schoolId: cls.school_id, classId: cls.id, studentId, actorUserId: p.user.id });
  return c.json({ code, link: (await inviteLinker(c.env.DB))(code) });
});

// ================================ student ================================

api.get('/student/:studentId/work', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const studentId = idParam(c.req.param('studentId'));
  if (!ownsStudent(p, studentId)) await deny(db, p, `student ${studentId}`);
  const me = p.students.find((s) => s.studentId === studentId)!;
  // One subject's tab (an empty `subject` is the work that has none): only what is shown is marked as seen.
  const subject = c.req.query('subject');
  // Everything still open comes first, soonest due, then the latest that is done. They are asked for apart so that
  // a long record of finished work can never push an old open task off the list.
  const listed = (open: boolean, limit: number) => many<any>(
    db,
    `SELECT w.id, w.status, w.note, w.reviewed_at, w.updated_at, a.id AS assignment_id, a.title, a.subject, a.instructions, a.due_at, e.started_at AS enrolled_at,
            ${teacherNameSql()} AS teacher
       FROM work w JOIN assignments a ON a.id = w.assignment_id
       LEFT JOIN enrolments e ON e.student_id = w.student_id AND e.class_id = a.class_id AND e.active = 1
      WHERE w.student_id = ? AND a.status <> 'draft' AND w.status ${open ? 'IN' : 'NOT IN'} (${marks(OPEN_STATUSES.length)})
        ${subject == null ? '' : `AND lower(COALESCE(a.subject, '')) = lower(?)`}
      ORDER BY a.due_at ${open ? '' : 'DESC'} LIMIT ${limit}`,
    studentId, ...OPEN_STATUSES, ...(subject == null ? [] : [subject.trim()]),
  );
  const rows = [...await listed(true, 60), ...await listed(false, 30)];
  // Work the teacher has closed (checked and complete, or called off) is only a line in a log for the student. The answer,
  // the files and the feedback stay with the teachers: the feedback reached the student as a message when it was given,
  // and what is still waiting on a teacher, or has to be redone, is shown in full.
  const closed = (status: string) => status === 'completed' || status === 'cancelled' || status === 'excused';
  const shown = rows.filter((w) => !closed(w.status));
  // ...except that the teacher's written feedback on work that was completed stays in the log line for a week.
  const now = new Date();
  const withNote = rows.filter((w) => w.status === 'completed' && feedbackShown(w.status, w.reviewed_at ?? w.updated_at, now));
  const ids = shown.map((w) => w.id);
  const [submissions, feedback, notes, finishedBy] = await Promise.all([
    ids.length ? many<any>(db, `SELECT sub.id, sub.work_id, sub.kind, sub.text, sub.mime, sub.file_name, sub.file_id IS NOT NULL AS has_file, sub.created_at
      FROM submissions sub WHERE sub.work_id IN (${marks(ids.length)}) ORDER BY sub.id`, ...ids) : [],
    ids.length ? many<any>(db, `SELECT f.work_id, f.source_key, f.text, f.decision, f.created_at FROM feedback f WHERE f.work_id IN (${marks(ids.length)}) ORDER BY f.id`, ...ids) : [],
    // The words only, not the files, and only what closed the work.
    withNote.length ? many<any>(db, `SELECT f.work_id, f.text, f.created_at FROM feedback f WHERE f.decision = 'completed' AND f.text <> '' AND f.work_id IN (${marks(withNote.length)}) ORDER BY f.id`, ...withNote.map((w) => w.id)) : [],
    // How many they have finished, in all: the number stays, the work does not.
    many<{ subject: string | null; n: number }>(db, `SELECT a.subject, COUNT(*) AS n FROM work w JOIN assignments a ON a.id = w.assignment_id
      WHERE w.student_id = ? AND a.status <> 'draft' AND w.status = 'completed' GROUP BY a.subject`, studentId),
  ]);
  const when = (v: string) => formatWhen(v, me.timezone);
  // The teacher's files: on the task itself, and on each piece of feedback.
  const onTasks = await taskFiles(db, shown.map((w) => w.assignment_id));
  const topics = await topicsOf(db, shown.map((w) => w.assignment_id));
  const onFeedback = await workFiles(db, feedback.map((f) => f.work_id), 'feedback');

  const items = rows.map((w) => closed(w.status)
    ? {
      workId: w.id, title: w.title, subject: w.subject, teacher: w.teacher, due: when(w.due_at), dueAt: w.due_at,
      status: w.status, statusLabel: studentStatusText(w.status as WorkStatus), log: true, doneAt: when(w.reviewed_at ?? w.updated_at),
      instructions: '', overdue: false, catchUp: false, files: [], submissions: [],
      feedback: notes.filter((f) => f.work_id === w.id).map((f) => ({ text: f.text, decision: 'completed', at: when(f.created_at), files: [] })),
      feedbackUntil: w.status === 'completed' && notes.some((f) => f.work_id === w.id) ? when(feedbackUntil(w.reviewed_at ?? w.updated_at)) : null,
    }
    : {
      workId: w.id, title: w.title, subject: w.subject, topic: topics.get(w.assignment_id) ?? null, instructions: w.instructions, teacher: w.teacher, due: when(w.due_at), dueAt: w.due_at,
      status: w.status, statusLabel: studentStatusText(w.status as WorkStatus), overdue: isOverdue(w.status, w.due_at), log: false,
      // Set for a task that was already past due when they joined this section: theirs to catch up on, not late.
      catchUp: isCatchUp(w.due_at, w.enrolled_at),
      files: onTasks.get(w.assignment_id) ?? [],
      submissions: submissions.filter((x) => x.work_id === w.id).map((x) => ({ id: x.id, kind: x.kind, text: x.text, mime: x.mime, fileName: x.file_name, hasFile: !!x.has_file, at: when(x.created_at) })),
      feedback: feedback.filter((f) => f.work_id === w.id).map((f) => ({ text: f.text, decision: f.decision, at: when(f.created_at), files: onFeedback.get(`${w.id}|${f.source_key}`) ?? [] })),
    });
  // What is due soonest first; what they are catching up on after the deadlines they are working to now.
  const todo = items.filter((i) => isOpen(i.status)).sort((a, b) => Number(a.catchUp) - Number(b.catchUp) || a.dueAt.localeCompare(b.dueAt));
  await markSeen(db, todo.map((i) => i.workId)); // they are looking at it right now
  return c.json({ todo, done: items.filter((i) => !isOpen(i.status)), finished: { total: finishedBy.reduce((n, x) => n + x.n, 0), bySubject: finishedBy } });
});

api.post('/student/work/:id/action', async (c) => {
  const p = c.get('p');
  const w = await requireOwnWork(c.env.DB, p, idParam(c.req.param('id')));
  const input = await body(c, z.object({ action: z.enum(['acknowledge', 'progress', 'block']), note: z.string().trim().max(200).optional() }));
  const ok =
    input.action === 'acknowledge' ? await acknowledge(c.env.DB, w.id, p.user.id)
    : input.action === 'progress' ? await reportProgress(c.env.DB, w.id, p.user.id)
    : await reportBlocked(c.env.DB, w.id, p.user.id, input.note || null);
  return c.json({ ok });
});

api.post('/student/work/:id/submit', async (c) => {
  const p = c.get('p');
  const w = await requireOwnWork(c.env.DB, p, idParam(c.req.param('id')));
  const input = await body(c, z.object({ text: maybeText(4000), attachmentIds: fileIds, requestId }));
  const uploads = await requireUploads(c.env.DB, p, input.attachmentIds);
  if (!input.text && !uploads.length) throw new BadRequest('Type your answer, or attach a photo or file.');
  const key = `app:${p.user.id}:${input.requestId}`;
  // Typed words and each file are separate pieces of one answer; the first one hands it in, the rest join it.
  let result: SubmitResult = 'duplicate';
  let handedIn = false;
  if (input.text) {
    result = await addSubmission(c.env.DB, { workId: w.id, kind: 'text', text: input.text, sourceKey: key, actorUserId: p.user.id });
    handedIn = true;
  }
  const pages = [];
  for (const u of uploads) {
    const piece = { workId: w.id, kind: u.kind, fileId: u.file_id, fileUniqueId: u.file_unique_id, fileName: u.file_name, mime: u.mime, sourceKey: `${key}:f${u.id}` };
    if (handedIn) pages.push(piece);
    else {
      result = await addSubmission(c.env.DB, { ...piece, actorUserId: p.user.id });
      handedIn = true;
    }
  }
  if (result !== 'closed') await addPages(c.env.DB, pages);
  return c.json({ result });
});

// The student chose the file, so its declared type is not trusted. Plain images and audio are shown
// in the app; anything else is a download, because a web page or an SVG opened there could run script.
const SHOWN_IN_APP = /^(image\/(jpeg|png|gif|webp)|audio\/[a-z0-9.+-]+)$/i;

/** Files are proxied so the bot token (part of Telegram's file URL) never reaches a client. */
async function fileResponse(env: Env, fileId: string | null, mime: string | null) {
  const file = fileId ? await downloadFile(env, fileId) : null;
  // Telegram only lets a bot download files up to 20 MB.
  if (!file) return Response.json({ error: 'Telegram would not hand over the file (bots can fetch up to 20 MB). Ask for a smaller photo or file.' }, { status: 404 });
  const shown = !!mime && SHOWN_IN_APP.test(mime);
  return new Response(file.bytes, {
    headers: {
      'content-type': shown ? mime! : 'application/octet-stream',
      'content-disposition': shown ? 'inline' : 'attachment',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    },
  });
}

api.get('/submissions/:id/file', async (c) => {
  const p = c.get('p');
  const s = await one<{ file_id: string | null; mime: string | null; student_id: number; class_id: number; teacher_id: number; subject: string | null; school_id: number }>(
    c.env.DB,
    `SELECT sub.file_id, sub.mime, w.student_id, a.class_id, a.teacher_id, a.subject, a.school_id FROM submissions sub JOIN work w ON w.id = sub.work_id JOIN assignments a ON a.id = w.assignment_id WHERE sub.id = ?`,
    idParam(c.req.param('id')),
  );
  // The teacher who manages the task, the student it is of, and the coordinator of the school (who reads the record).
  if (!s || !(manages(p, s) || ownsStudent(p, s.student_id) || coordinates(p, s.school_id))) return deny(c.env.DB, p, `file ${c.req.param('id')}`);
  return fileResponse(c.env, s.file_id, s.mime);
});

// Files that ride along with a task, a reply or feedback. Always optional: the app sends the file first
// (here), and the form that follows may list its id. The file itself goes to Telegram, which keeps it.
// The request body is the file (not a form), so the Worker has almost nothing to do with it.
api.post('/uploads', async (c) => {
  const p = c.get('p');
  if (Number(c.req.header('content-length') ?? 0) > MAX_BYTES) throw new UploadRefused(`That file is over ${MAX_BYTES / 1024 / 1024} MB. Send a smaller one, or a photo of it.`, 413);
  const file = await receiveUpload(c.env, p, {
    name: decodeName(c.req.query('name') ?? ''), mime: c.req.header('content-type') ?? '', bytes: await c.req.arrayBuffer(),
  });
  return c.json({ file });
});

api.get('/attachments/:id/file', async (c) => {
  const a = await requireAttachment(c.env.DB, c.get('p'), idParam(c.req.param('id')));
  return fileResponse(c.env, a.file_id, a.mime);
});

// ================================ alerts ================================
// The Alerts tab and the numbers on it. `for` names who it is for ("student:7", "teacher" or
// "coordinator:3") and is checked against the signed-in person like any other id.

const audience = z.string().regex(/^(student:\d+|teacher|coordinator:\d+)$/, 'Bad request');
type Audience =
  | { kind: 'student'; student: StudentProfile }
  | { kind: 'teacher'; p: Principal }
  | { kind: 'coordinator'; schoolId: number };

async function audienceOf(db: D1Database, p: Principal, full: Principal, who: string): Promise<Audience> {
  const [kind, id] = audience.parse(who).split(':');
  if (kind === 'student') {
    const student = full.students.find((s) => s.studentId === Number(id));
    return student ? { kind, student } : deny(db, full, `student ${id}`);
  }
  if (kind === 'teacher') return p.teaching.length ? { kind, p } : deny(db, p, 'teacher alerts');
  await requireCoordinator(db, full, Number(id));
  return { kind: 'coordinator', schoolId: Number(id) };
}

api.get('/alerts', async (c) => {
  const db = c.env.DB;
  const full = c.get('full');
  const who = await audienceOf(db, c.get('p'), full, c.req.query('for') ?? '');
  const subject = c.req.query('subject');
  const list = who.kind === 'student' ? await studentAlerts(db, full.user.id, who.student, { subject })
    : who.kind === 'teacher' ? await teacherAlerts(db, who.p)
    : await coordinatorAlerts(db, who.schoolId);
  // The number on the tab is asked for often and needs no list.
  return c.json(c.req.query('summary') ? { count: list.count, bySubject: list.bySubject } : list);
});

/** "I have looked": the whole list, or (for a student) one subject. What still waits on them keeps counting. */
api.post('/alerts/read', async (c) => {
  const db = c.env.DB;
  const full = c.get('full');
  const input = await body(c, z.object({ for: audience, subject: z.string().max(60).nullable().optional() }));
  const who = await audienceOf(db, c.get('p'), full, input.for);
  if (who.kind === 'student') await markLooked(db, full.user.id, studentScope(who.student.studentId), input.subject ?? null);
  else if (who.kind === 'teacher') await markLooked(db, full.user.id, teacherScope(who.p), null);
  else await markLooked(db, full.user.id, coordinatorScope(who.schoolId), null);
  return c.json({ ok: true });
});

api.get('/student/:studentId/subjects', async (c) => {
  const p = c.get('p');
  const studentId = idParam(c.req.param('studentId'));
  const me = p.students.find((s) => s.studentId === studentId);
  if (!me) await deny(c.env.DB, p, `student ${studentId}`);
  return c.json(await studentSubjects(c.env.DB, p.user.id, me!));
});

// ============================== coordinator ==============================

api.get('/coordinator/schools/:id', async (c) => {
  const p = c.get('p');
  const db = c.env.DB;
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(db, p, schoolId);
  const school = (await one<any>(db, 'SELECT name, quiet_start, quiet_end, timezone FROM schools WHERE id = ?', schoolId))!;
  const now = nowIso();
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();

  // The overview is counts; what a child wrote is in the student's record (read-only, and kept as an audit line).
  const [overview, everyone] = await Promise.all([classOverview(db, schoolId), schoolStudents(db, schoolId)]);
  // The numbers on a class card are counted from the very list they open (the Students tab), so the two cannot differ.
  const classes = overview.map((x) => ({ ...x, states: stateCounts(everyone.students.filter((s) => s.classId === x.classId)) }));
  const health = await one<any>(
    db,
    `SELECT (SELECT COUNT(*) FROM outbox WHERE school_id = ?1 AND status = 'pending') AS pendingMessages,
            (SELECT COUNT(*) FROM outbox WHERE school_id = ?1 AND status = 'failed' AND created_at > ?2) AS failedMessages,
            (SELECT COUNT(*) FROM events WHERE (school_id = ?1 OR school_id IS NULL) AND type = 'model_failure' AND created_at > ?3) AS modelFailures24h`,
    schoolId, weekAgo, new Date(Date.now() - 86400_000).toISOString(),
  );
  const lastTick = await getSetting(db, 'last_tick');
  const you = await one<{ display_name: string }>(db, `SELECT display_name FROM staff WHERE school_id = ? AND user_id = ? AND role = 'coordinator' LIMIT 1`, schoolId, p.user.id);
  const invites = await many<any>(
    db,
    `SELECT i.code, i.display_name, i.kind, i.subject, c.name AS class_name FROM invites i LEFT JOIN classes c ON c.id = i.class_id
      WHERE i.school_id = ? AND i.kind <> 'student' AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at`,
    schoolId, now,
  );
  const link = await inviteLinker(db);
  return c.json({
    school: { name: school.name, quietStart: school.quiet_start, quietEnd: school.quiet_end },
    you: { name: you?.display_name ?? '' },
    classes,
    staffInvites: invites.map((i) => ({ name: i.display_name, kind: i.kind, subject: i.subject, className: i.class_name, code: i.code, link: link(i.code) })),
    health: { ...health, lastJobRun: lastTick ? formatWhen(lastTick, school.timezone) : null },
  });
});

api.get('/coordinator/classes/:classId/roster', async (c) => {
  const cls = await requireCoordinatedClass(c.env.DB, c.get('p'), idParam(c.req.param('classId')));
  return c.json({ students: await roster(c.env.DB, cls.id, await inviteLinker(c.env.DB)) });
});

// ---- the coordinator reads: any student of the school, any teacher, any section ----
// Read-only, and every opening of a student's record is kept as a line in the audit trail. The coordinator sees all
// subjects (a subject can be picked to narrow it); a teacher sees only the tasks they manage.

async function coordinatorReads(c: Context<App>) {
  const db = c.env.DB;
  const p = c.get('p');
  const student = await requireCoordinatedStudent(db, p, idParam(c.req.param('studentId') ?? ''));
  const grant = p.coordinatorOf.find((g) => g.schoolId === student.school_id)!;
  const view: RecordView = { by: 'coordinator', scope: schoolScope(student.school_id), classIds: null, tz: grant.timezone };
  const subject = c.req.query('subject') ?? null;
  return { db, p, student, view, subject };
}

api.get('/coordinator/students/:studentId/record', async (c) => {
  const { db, p, student, view, subject } = await coordinatorReads(c);
  // Kept once an hour for the same reader and student: narrowing the record to a subject is not a new look.
  await recordOnce(db, { type: 'record_viewed', schoolId: student.school_id, studentId: student.id, actorUserId: p.user.id, detail: 'coordinator' }, 60);
  const out = await studentRecord(db, student.id, view, { link: await inviteLinker(db), subject });
  return out ? c.json(out) : deny(db, p, `student ${student.id}`);
});

api.get('/coordinator/students/:studentId/tasks', async (c) => {
  const { db, student, view, subject } = await coordinatorReads(c);
  return c.json(await studentTasks(db, student.id, view, { subject, offset: Number(c.req.query('offset')) || 0 }));
});

api.get('/coordinator/students/:studentId/activity', async (c) => {
  const { db, student, view, subject } = await coordinatorReads(c);
  return c.json(await studentActivity(db, student.id, view, { subject, before: Number(c.req.query('before')) || null }));
});

/** A section's students, one tile each, in every subject (or one: `?subject=`). */
api.get('/coordinator/classes/:classId/students', async (c) => {
  const db = c.env.DB;
  const cls = await requireCoordinatedClass(db, c.get('p'), idParam(c.req.param('classId')));
  // Where each student stands is worked out by the rules of a teacher's home screen, over every task of the school (or of one subject).
  const scope = schoolScope(cls.school_id, c.req.query('subject') ?? null);
  const [tiles, triage, subjects] = await Promise.all([
    classTiles(db, [cls.id], scope),
    triageOf(db, scope),
    many<{ subject: string | null }>(db, `SELECT DISTINCT subject FROM assignments WHERE class_id = ? AND status = 'published' ORDER BY subject`, cls.id),
  ]);
  return c.json({ classId: cls.id, className: cls.name, subjects: subjects.map((x) => x.subject).filter(Boolean), students: withAttention(tiles, triage) });
});

/**
 * Every student of the school, A to Z, one tile each, in every subject (or one: `?subject=`). The coordinator's Students tab.
 * Read-only; the lists of students are not logged, a student's record is (when she opens it).
 */
api.get('/coordinator/schools/:id/students', async (c) => {
  const db = c.env.DB;
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(db, c.get('p'), schoolId);
  return c.json(await schoolStudents(db, schoolId, { subject: c.req.query('subject') ?? null }));
});

/** The teachers of the school, a tile each: who they are, what they take, how their sections are doing. */
api.get('/coordinator/schools/:id/teachers', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const tz = p.coordinatorOf.find((g) => g.schoolId === schoolId)!.timezone;
  return c.json({ teachers: await teacherTiles(c.env.DB, schoolId, await inviteLinker(c.env.DB), { tz }) });
});

/** One teacher as they see themselves: their four numbers and the people behind them, and the sections they cover. */
api.get('/coordinator/teachers/:staffId/overview', async (c) => {
  const db = c.env.DB;
  const p = c.get('p');
  const { row, teacher } = await teacherSeenByCoordinator(db, p, idParam(c.req.param('staffId')));
  const tz = p.coordinatorOf.find((g) => g.schoolId === row.school_id)!.timezone;
  const ids = teachingClassIds(teacher);
  const [tiles, triage, notJoined, roster] = await Promise.all([
    teacherTiles(db, row.school_id, await inviteLinker(db), { tz }), buildTriage(db, teacher), unjoined(db, ids), classTiles(db, ids, managedFilter(teacher)),
  ]);
  const me = tiles.find((t) => t.userId === row.user_id && t.name === row.display_name);
  // Each section's numbers are counted from the list the teacher has for it, as the coordinator sees that list.
  const shown = withAttention(roster, triage);
  const states = Object.fromEntries(ids.map((id) => [id, stateCounts(shown.filter((x) => x.classId === id))]));
  return c.json({ teacher: me ?? null, triage: withUnjoined(triage, notJoined), states });
});

api.post('/coordinator/schools/:id/classes', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const { name } = await body(c, z.object({ name: text(20) }));
  const classId = await createClass(c.env.DB, schoolId, name);
  await record(c.env.DB, { type: 'class_created', schoolId, classId, actorUserId: p.user.id, detail: name });
  return c.json({ classId });
});

api.post('/coordinator/classes/:classId/teachers', async (c) => {
  const p = c.get('p');
  const cls = await requireCoordinatedClass(c.env.DB, p, idParam(c.req.param('classId')));
  const input = await body(c, z.object({ name: text(80), subject: z.string().trim().max(40).optional() }));
  const code = await createInvite(c.env.DB, { schoolId: cls.school_id, kind: 'teacher', classId: cls.id, subject: input.subject || null, displayName: input.name });
  await record(c.env.DB, { type: 'teacher_invited', schoolId: cls.school_id, classId: cls.id, actorUserId: p.user.id, detail: input.name });
  return c.json({ code, link: (await inviteLinker(c.env.DB))(code) });
});

// ---- people: the coordinator adds, moves, makes inactive, transfers, replaces and deletes ----
// Each target is loaded by its id and its school is taken from that row (access.ts), so an id from
// another school, or one that was made up, is the same 404 as anything else. Deleting asks for
// {"confirm": true} in the request itself, so no stray call can erase anyone.

const confirmed = z.object({ confirm: z.literal(true, 'Confirm to continue.') });
const refuse = (what: string): never => { throw new BadRequest(what); };

api.get('/coordinator/schools/:id/people', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  return c.json(await peopleOverview(c.env.DB, schoolId, await inviteLinker(c.env.DB)));
});

api.post('/coordinator/students/:id/move', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  const { classId } = await body(c, z.object({ classId: z.number().int() }));
  const target = await requireCoordinatedClass(c.env.DB, p, classId);
  if (target.school_id !== s.school_id) await deny(c.env.DB, p, `class ${classId}`);
  const moved = await moveStudent(c.env.DB, s.id, target.id, p.user.id);
  if (!moved) throw new BadRequest('Pick a different section. A student who is inactive or transferred is made active instead.');
  return c.json({ ok: true });
});

api.post('/coordinator/students/:id/inactivate', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  if ((await inactivateStudent(c.env.DB, s.id, p.user.id)) !== 'ok') refuse(`${s.name} is not in a section right now.`);
  return c.json({ ok: true });
});

api.post('/coordinator/students/:id/activate', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  const { classId } = await body(c, z.object({ classId: z.number().int({ message: 'Pick the section.' }) }));
  const target = await requireCoordinatedClass(c.env.DB, p, classId);
  if (target.school_id !== s.school_id) await deny(c.env.DB, p, `class ${classId}`);
  const r = await activateStudent(c.env.DB, s.id, target.id, p.user.id);
  if (r.result === 'already') refuse(`${s.name} is already in a section.`);
  if (r.result !== 'ok') await deny(c.env.DB, p, `class ${classId}`);
  return c.json({ ok: true, code: r.code ?? null, link: r.code ? (await inviteLinker(c.env.DB))(r.code) : null });
});

api.post('/coordinator/students/:id/transfer', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  const school = (await one<{ timezone: string }>(c.env.DB, 'SELECT timezone FROM schools WHERE id = ?', s.school_id))!;
  const input = await body(c, z.object({
    note: z.string().trim().max(120).optional(),
    on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-12.').optional(),
  }));
  const r = await transferStudent(c.env.DB, s.id, { on: input.on ?? localDayKey(new Date(), school.timezone), note: input.note }, p.user.id);
  if (r !== 'ok') refuse(`${s.name} is already marked as transferred.`);
  return c.json({ ok: true });
});

api.post('/coordinator/students/:id/delete', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  await body(c, confirmed);
  await deleteStudent(c.env.DB, s.id, p.user.id);
  return c.json({ ok: true });
});

// A spelling fixed. The same permission as every other people control: the coordinator of the person's own school.
// The name is checked in renameStudent / renameTeacher (letters, length, a name already taken), not here.
const newName = z.object({ name: z.string().max(400) });
const renamed = (r: Awaited<ReturnType<typeof renameStudent>>) => (r.ok ? { ok: true, name: r.name, changed: r.changed } : refuse(r.error));

api.post('/coordinator/students/:id/rename', async (c) => {
  const p = c.get('p');
  const s = await requireCoordinatedStudent(c.env.DB, p, idParam(c.req.param('id')));
  const input = await body(c, newName);
  return c.json(renamed(await renameStudent(c.env.DB, s.id, input.name, p.user.id)));
});

const inviteList = async (db: D1Database, invites: { code: string; classId: number; className: string; subject: string | null }[]) => {
  const link = await inviteLinker(db);
  return invites.map((i) => ({ code: i.code, link: link(i.code), className: i.className, subject: i.subject }));
};

api.post('/coordinator/schools/:id/teachers', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const input = await body(c, z.object({
    name: text(80), subject: text(40), classIds: z.array(z.number().int()).min(1, 'Pick at least one section.').max(12),
  }));
  for (const id of input.classIds) { if ((await requireCoordinatedClass(c.env.DB, p, id)).school_id !== schoolId) await deny(c.env.DB, p, `class ${id}`); }
  const r = await addTeacher(c.env.DB, schoolId, input.name, input.subject, input.classIds, p.user.id);
  if (!r.ok) refuse(r.error);
  return c.json({ invites: await inviteList(c.env.DB, (r as { invites: any[] }).invites) });
});

/** An active teacher is named by any one of their grants. */
async function activeTeacher(c: { env: Env; get: (k: 'p') => Principal; req: { param: (n: string) => string } }) {
  return loadTeacher(c.env.DB, await requireCoordinatedTeacher(c.env.DB, c.get('p'), idParam(c.req.param('id'))));
}
const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
/** An inactive teacher is named by the key their sections are kept under. */
async function inactiveTeacher(c: { env: Env; get: (k: 'p') => Principal; req: { param: (n: string) => string } }) {
  const key = `${INACTIVE_PREFIX}${uuid.parse(c.req.param('key'))}`;
  return loadInactiveTeacher(c.env.DB, key, await requireCoordinatedRecord<InactiveRecord>(c.env.DB, c.get('p'), key));
}

api.post('/coordinator/teachers/:id/replace', async (c) => {
  const p = c.get('p');
  const t = await activeTeacher(c);
  const input = await body(c, z.object({ name: text(80), confirm: z.literal(true) }));
  const r = await replaceTeacher(c.env.DB, t, input.name, p.user.id);
  if (!r.ok) refuse(r.error);
  return c.json({ invites: await inviteList(c.env.DB, (r as { invites: any[] }).invites) });
});
api.post('/coordinator/teachers/:id/inactivate', async (c) => {
  const t = await activeTeacher(c);
  const input = await body(c, z.object({ backOn: dayText }));
  const backOn = checkedDay(input.backOn, c.get('p').coordinatorOf.find((g) => g.schoolId === t.schoolId)?.timezone, 'The day they are back');
  if ((await inactivateTeacher(c.env.DB, t, c.get('p').user.id, backOn)) !== 'ok') refuse('This teacher only covers another section. End the cover instead.');
  return c.json({ ok: true });
});
api.post('/coordinator/teachers/:id/delete', async (c) => {
  const t = await activeTeacher(c);
  await body(c, confirmed);
  await deleteTeacher(c.env.DB, t, c.get('p').user.id);
  return c.json({ ok: true });
});
api.post('/coordinator/teachers/:id/rename', async (c) => {
  const t = await activeTeacher(c);
  const input = await body(c, newName);
  return c.json(renamed(await renameTeacher(c.env.DB, t, input.name, c.get('p').user.id)));
});

api.post('/coordinator/inactive-teachers/:key/activate', async (c) => {
  const t = await inactiveTeacher(c);
  await activateTeacher(c.env.DB, t, c.get('p').user.id);
  return c.json({ ok: true });
});
api.post('/coordinator/inactive-teachers/:key/replace', async (c) => {
  const t = await inactiveTeacher(c);
  const input = await body(c, z.object({ name: text(80), confirm: z.literal(true) }));
  const r = await replaceTeacher(c.env.DB, t, input.name, c.get('p').user.id);
  if (!r.ok) refuse(r.error);
  return c.json({ invites: await inviteList(c.env.DB, (r as { invites: any[] }).invites) });
});
api.post('/coordinator/inactive-teachers/:key/delete', async (c) => {
  const t = await inactiveTeacher(c);
  await body(c, confirmed);
  await deleteTeacher(c.env.DB, t, c.get('p').user.id);
  return c.json({ ok: true });
});
api.post('/coordinator/inactive-teachers/:key/rename', async (c) => {
  const t = await inactiveTeacher(c);
  const input = await body(c, newName);
  return c.json(renamed(await renameTeacher(c.env.DB, t, input.name, c.get('p').user.id)));
});

api.post('/coordinator/invites/:code/revoke', async (c) => {
  const p = c.get('p');
  const invite = await requireCoordinatedInvite(c.env.DB, p, c.req.param('code').toUpperCase());
  // Student codes are reissued from the class roster; only a teacher's waiting invite is cancelled here.
  if (invite.kind !== 'teacher' || invite.used_at || invite.revoked_at) refuse('There is nothing to cancel.');
  await cancelInvite(c.env.DB, invite.code, invite.school_id, invite.display_name, p.user.id);
  return c.json({ ok: true });
});

// A teacher who has not joined yet is only a name on the invites waiting for them. If the same name has joined for another
// section, this is that teacher: they are renamed whole, which takes the waiting invites with them.
api.post('/coordinator/invites/:code/rename', async (c) => {
  const p = c.get('p');
  const invite = await requireCoordinatedInvite(c.env.DB, p, c.req.param('code').toUpperCase());
  if (invite.kind !== 'teacher' || invite.used_at || invite.revoked_at) refuse('There is nothing to rename here. A student is renamed from their own row, and a teacher who has joined from their card.');
  const input = await body(c, newName);
  const joined = await one<StaffRow>(
    c.env.DB, `SELECT id, school_id, user_id, class_id, subject, display_name FROM staff WHERE school_id = ? AND role = 'teacher' AND display_name = ? ORDER BY id LIMIT 1`,
    invite.school_id, invite.display_name);
  const who = joined ? await loadTeacher(c.env.DB, joined) : { schoolId: invite.school_id, userId: null, name: invite.display_name, grants: [] };
  return c.json(renamed(await renameTeacher(c.env.DB, who, input.name, p.user.id)));
});

// A subject nobody teaches: the coordinator ASKS the same subject's teacher from another section. Nothing
// moves until that teacher accepts (below); asking someone else takes back the question that was waiting.
api.post('/coordinator/schools/:id/covers', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const input = await body(c, z.object({ classId: z.number().int(), subject: text(40), teacherId: z.number().int(), until: dayText }));
  const target = await requireCoordinatedClass(c.env.DB, p, input.classId);
  const from = await requireCoordinatedTeacher(c.env.DB, p, input.teacherId);
  if (target.school_id !== schoolId || from.school_id !== schoolId) await deny(c.env.DB, p, `cover ${input.classId}`);
  const until = checkedDay(input.until, p.coordinatorOf.find((g) => g.schoolId === schoolId)?.timezone, 'The last day');
  const r = await requestCover(c.env.DB, schoolId, target.id, input.subject, from, p.user.id, until);
  if (!r.ok) return refuse(r.error === 'has_teacher' ? `${from.subject} in ${target.name} already has a teacher.` : 'A cover teaches the same subject in another section.');
  return c.json({ ok: true, requested: true, id: r.id, teacher: from.display_name });
});
api.post('/coordinator/covers/requests/:id/withdraw', async (c) => {
  const p = c.get('p');
  const r = await requireCoordinatedCoverRequest(c.env.DB, p, idParam(c.req.param('id')));
  if (!(await withdrawCover(c.env.DB, r, p.user.id))) refuse('This request is already answered.');
  return c.json({ ok: true });
});

// The teacher who was asked. The account-wide principal: the question is for the person, whichever of their
// teacher names the app is showing, and it has to be answered before anything else is done.
api.get('/covers/pending', async (c) => c.json({ requests: await pendingFor(c.env.DB, c.get('full').user.id) }));
const answerCover = (accept: boolean) => async (c: any) => {
  const full = c.get('full') as Principal;
  const r = await requireCoverRequestFor(c.env.DB, full, idParam(c.req.param('id')));
  const result = accept ? await acceptCover(c.env.DB, r) : await declineCover(c.env.DB, r);
  return c.json({ ok: result === 'ok', result, className: (await one<{ name: string }>(c.env.DB, 'SELECT name FROM classes WHERE id = ?', r.class_id))?.name ?? '', subject: r.subject });
};
api.post('/covers/requests/:id/accept', answerCover(true));
api.post('/covers/requests/:id/decline', answerCover(false));

api.post('/coordinator/covers/end', async (c) => {
  const p = c.get('p');
  const { teacherId } = await body(c, z.object({ teacherId: z.number().int() }));
  const grant = await requireCoordinatedTeacher(c.env.DB, p, teacherId);
  if (!(await endCover(c.env.DB, grant, p.user.id))) refuse('This is not a cover.');
  return c.json({ ok: true });
});

api.post('/coordinator/schools/:id/settings', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24-hour.');
  const input = await body(c, z.object({ quietStart: hm, quietEnd: hm }));
  await run(c.env.DB, 'UPDATE schools SET quiet_start = ?, quiet_end = ? WHERE id = ?', input.quietStart, input.quietEnd, schoolId);
  // Messages already held for the old window are looked at again under the new one.
  await run(c.env.DB, `UPDATE outbox SET not_before = ? WHERE school_id = ? AND status = 'pending' AND attempts = 0`, ASAP, schoolId);
  await record(c.env.DB, { type: 'settings_changed', schoolId, actorUserId: p.user.id, detail: `quiet ${input.quietStart}-${input.quietEnd}` });
  return c.json({ ok: true });
});

// Her own name, and nobody else's: the school comes from the address and the person from who is signed in.
api.post('/coordinator/schools/:id/my-name', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  const input = await body(c, newName);
  return c.json(renamed(await renameCoordinator(c.env.DB, schoolId, p.user.id, input.name)));
});

// The golden set against whatever model is live, a few cases per request.
api.post('/coordinator/schools/:id/language-check', async (c) => {
  const p = c.get('p');
  const schoolId = idParam(c.req.param('id'));
  await requireCoordinator(c.env.DB, p, schoolId);
  if (!demoMode(c.env)) throw new AccessDenied('demo');
  const { from } = await body(c, z.object({ from: z.number().int().min(0) }));
  const results = await Promise.all(CASES.slice(from, from + 5).map((x) => runCase(c.env, x, { actorUserId: p.user.id, schoolId })));
  log('language_check', { from, passed: results.filter((r) => !r.wrong.length).length, of: results.length });
  // `unavailable` tells the page the model did not answer, as against answering wrongly, so it can stop and say so.
  return c.json({ total: CASES.length, results: results.map(({ id, group, wrong, unavailable }) => ({ id, group, wrong, unavailable })) });
});

// ================================= demo ==================================

api.post('/demo/remind', async (c) => {
  const p = c.get('p');
  if (!demoMode(c.env)) throw new AccessDenied('demo');
  if (!p.teaching.length) await deny(c.env.DB, p, 'run reminders');
  const { hours } = await body(c, z.object({ hours: z.number().refine((h) => DEMO_JUMPS.includes(h), 'Pick one of the offered times.') }));
  const asOf = new Date(Date.now() + hours * 3600_000);
  const lines = await runReminders(c.env, { asOf, only: managedFilter(p) });
  return c.json({ asOf: formatWhen(asOf, p.teaching[0].timezone), lines, summary: describeRun(lines) });
});
