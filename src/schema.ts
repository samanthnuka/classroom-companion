/**
 * The whole data model, applied idempotently by POST /admin/setup.
 *
 * Relationships:
 *   school 1─n classes, students, staff grants, invites, assignments
 *   user (a Telegram account) 1─n staff grants (coordinator | teacher-of-class)
 *   user 1─n students (siblings often share one family phone)
 *   student n─1 active class (via enrolments, so a class move keeps history)
 *   assignment 1─n work (one row per targeted student) 1─n submissions, feedback, reminders
 *
 * Status columns deliberately have no CHECK constraint: the allowed values live in
 * src/domain/status.ts, so adding a status does not need a table migration.
 */
export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,

  `CREATE TABLE IF NOT EXISTS schools (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    quiet_start TEXT NOT NULL DEFAULT '21:00',
    quiet_end TEXT NOT NULL DEFAULT '07:00',
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    tg_id INTEGER NOT NULL UNIQUE,
    chat_id INTEGER NOT NULL,
    tg_name TEXT,
    tg_username TEXT,
    acting_as TEXT,
    reachable INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS classes (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES schools(id),
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (school_id, name)
  )`,

  `CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES schools(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('coordinator','teacher')),
    class_id INTEGER REFERENCES classes(id),
    subject TEXT,
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS staff_unique ON staff (school_id, user_id, role, IFNULL(class_id,0), IFNULL(subject,''))`,

  `CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES schools(id),
    name TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),
    linked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS students_user ON students (user_id)`,

  `CREATE TABLE IF NOT EXISTS enrolments (
    id INTEGER PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    active INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    ended_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS enrolments_one_active ON enrolments (student_id) WHERE active = 1`,
  `CREATE INDEX IF NOT EXISTS enrolments_class ON enrolments (class_id, active)`,

  `CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES schools(id),
    kind TEXT NOT NULL CHECK (kind IN ('coordinator','teacher','student')),
    class_id INTEGER REFERENCES classes(id),
    subject TEXT,
    student_id INTEGER REFERENCES students(id),
    display_name TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by INTEGER REFERENCES users(id),
    revoked_at TEXT,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS assignments (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL REFERENCES schools(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    subject TEXT,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    target_ids TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    source_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    published_at TEXT,
    cancelled_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS assignments_class ON assignments (class_id, status, due_at)`,

  `CREATE TABLE IF NOT EXISTS work (
    id INTEGER PRIMARY KEY,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id),
    student_id INTEGER NOT NULL REFERENCES students(id),
    status TEXT NOT NULL DEFAULT 'assigned',
    delivered_at TEXT,
    seen_at TEXT,
    blocked_at TEXT,
    note TEXT,
    flag TEXT,
    flag_at TEXT,
    submitted_at TEXT,
    reviewed_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE (assignment_id, student_id)
  )`,
  `CREATE INDEX IF NOT EXISTS work_student ON work (student_id, status)`,

  `CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY,
    work_id INTEGER NOT NULL REFERENCES work(id),
    kind TEXT NOT NULL,
    text TEXT,
    file_id TEXT,
    file_unique_id TEXT,
    file_name TEXT,
    mime TEXT,
    source_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS submissions_same_file ON submissions (work_id, file_unique_id) WHERE file_unique_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS submissions_work ON submissions (work_id)`,

  `CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY,
    work_id INTEGER NOT NULL REFERENCES work(id),
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    text TEXT NOT NULL,
    decision TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS feedback_work ON feedback (work_id)`,

  `CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY,
    work_id INTEGER NOT NULL REFERENCES work(id),
    kind TEXT NOT NULL,
    due_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (work_id, kind, due_at)
  )`,

  `CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL,
    user_id INTEGER,
    student_id INTEGER,
    work_id INTEGER,
    assignment_id INTEGER,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT NOT NULL UNIQUE,
    not_before TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    chat_id INTEGER,
    tg_message_id INTEGER,
    claimed_at TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (status, not_before)`,
  `CREATE INDEX IF NOT EXISTS outbox_message ON outbox (chat_id, tg_message_id)`,

  `CREATE TABLE IF NOT EXISTS chat_state (
    user_id INTEGER PRIMARY KEY,
    state TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    expires_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS updates_seen (update_id INTEGER PRIMARY KEY, received_at TEXT NOT NULL)`,

  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    school_id INTEGER,
    class_id INTEGER,
    assignment_id INTEGER,
    student_id INTEGER,
    actor_user_id INTEGER,
    type TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS events_recent ON events (school_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS events_actor ON events (actor_user_id, type, created_at)`,
];

/**
 * Files that ride along with a task, a reply or feedback. The bytes stay in Telegram: a row is a
 * `file_id` and who may see it. A row with no `purpose` is an upload nobody has attached yet; attaching
 * copies it (so one upload can go to both sections), and `attachments_once` makes a retry harmless.
 * Also created on first use (`ensureAttachments`), so a deploy does not need "Reconnect" before the first file.
 */
export const ATTACHMENTS = [
  `CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL,
    uploaded_by INTEGER NOT NULL,
    via TEXT NOT NULL DEFAULT 'app',
    purpose TEXT,
    assignment_id INTEGER,
    work_id INTEGER,
    ref TEXT,
    upload_id INTEGER,
    kind TEXT NOT NULL,
    file_id TEXT NOT NULL,
    file_unique_id TEXT,
    file_name TEXT,
    mime TEXT,
    size INTEGER,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS attachments_assignment ON attachments (assignment_id)`,
  `CREATE INDEX IF NOT EXISTS attachments_work ON attachments (work_id)`,
  `CREATE INDEX IF NOT EXISTS attachments_uploader ON attachments (uploaded_by, purpose, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS attachments_once ON attachments (upload_id, COALESCE(assignment_id, 0), COALESCE(work_id, 0), COALESCE(ref, ''))`,
];

/**
 * A cover the coordinator has asked for and the teacher has not answered yet. Nothing is granted
 * until the teacher accepts. One question stands per section and subject; asking again replaces it.
 * Also created on first use (`ensureCoverRequests`), so a deploy does not need "Reconnect" first.
 */
export const COVER_REQUESTS = [
  `CREATE TABLE IF NOT EXISTS cover_requests (
    id INTEGER PRIMARY KEY,
    school_id INTEGER NOT NULL,
    class_id INTEGER NOT NULL,
    subject TEXT NOT NULL,
    staff_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    teacher_name TEXT NOT NULL,
    absent_name TEXT,
    incoming_name TEXT,
    requested_by INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cover_requests_one_pending ON cover_requests (class_id, lower(subject)) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS cover_requests_teacher ON cover_requests (user_id, status)`,
  `CREATE INDEX IF NOT EXISTS cover_requests_school ON cover_requests (school_id, status, decided_at)`,
];

/** The chapter or topic a task is about, when the teacher says (optional; it helps tell "already done" from "different work"). */
export const ASSIGNMENT_TOPICS = [
  `CREATE TABLE IF NOT EXISTS assignment_topics (
    assignment_id INTEGER PRIMARY KEY REFERENCES assignments(id),
    topic TEXT NOT NULL
  )`,
];

export const TABLES = [
  'assignment_topics', 'cover_requests', 'attachments', 'events', 'updates_seen', 'chat_state', 'outbox', 'reminders', 'feedback', 'submissions',
  'work', 'assignments', 'invites', 'enrolments', 'students', 'staff', 'classes', 'users',
  'schools', 'settings',
];

export async function applySchema(db: D1Database) {
  await db.batch([...SCHEMA, ...ATTACHMENTS, ...COVER_REQUESTS, ...ASSIGNMENT_TOPICS].map((sql) => db.prepare(sql)));
}

const attachmentsReady = new WeakSet<D1Database>();

/** The attachments table, made the first time anything needs it (once per Worker instance). */
export async function ensureAttachments(db: D1Database) {
  if (attachmentsReady.has(db)) return;
  await db.batch(ATTACHMENTS.map((sql) => db.prepare(sql)));
  attachmentsReady.add(db);
}

const coverRequestsReady = new WeakSet<D1Database>();

/** The cover requests table, made the first time anything needs it (once per Worker instance). */
export async function ensureCoverRequests(db: D1Database) {
  if (coverRequestsReady.has(db)) return;
  await db.batch(COVER_REQUESTS.map((sql) => db.prepare(sql)));
  coverRequestsReady.add(db);
}

const topicsReady = new WeakSet<D1Database>();

/** The topics table, made the first time anything needs it (once per Worker instance). */
export async function ensureTopics(db: D1Database) {
  if (topicsReady.has(db)) return;
  await db.batch(ASSIGNMENT_TOPICS.map((sql) => db.prepare(sql)));
  topicsReady.add(db);
}

/** Demo reset only. */
export async function dropSchema(db: D1Database) {
  await db.batch(TABLES.map((t) => db.prepare(`DROP TABLE IF EXISTS ${t}`)));
}
