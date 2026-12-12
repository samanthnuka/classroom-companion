// The briefing a teacher gets in chat: a model-written opening line over a rule-built list.
// If the model is down or says something it should not, the list stands on its own.

import type { Env } from '../env';
import { many, marks, nowIso, run } from '../lib/db';
import { localDayKey, localParts } from '../lib/time';
import { listNames } from '../lib/text';
import { writeDigestSummary } from '../llm/understand';
import { enqueue } from '../messaging/outbox';
import { POLICY } from '../policy';
import { loadPrincipal, teachingClassIds, type Principal, type UserRow } from './access';
import { buildTriage, type Triage } from './triage';

const TOP = 6;

export function recentLine({ handedIn, stuck, asked }: Triage['recent']): string {
  const parts = [
    handedIn && `${handedIn} handed in`,
    stuck && `${stuck} got stuck`,
    asked && `${asked} asked a question`,
  ].filter(Boolean);
  return `Last 24 h: ${parts.length ? parts.join(' · ') : 'nothing new from students'}`;
}

export function digestList(t: Triage): string {
  const lines: string[] = [];
  if (t.needsYou.length) {
    lines.push('Talk to:');
    for (const [i, p] of t.needsYou.slice(0, TOP).entries()) {
      const first = p.items[0];
      const more = p.items.length > 1 ? ` (+${p.items.length - 1} more)` : '';
      lines.push(`${i + 1}. ${p.name} (${p.className}) — ${first.label} · ${first.title}${more}`);
    }
    if (t.needsYou.length > TOP) lines.push(`…and ${t.needsYou.length - TOP} more in the app.`);
  } else {
    lines.push(t.notJoined.length ? 'Nobody who has joined needs chasing right now.' : 'Nobody needs chasing right now. 🎉');
  }
  lines.push('', `📥 To review: ${t.toReview.length}   ✅ On track: ${t.onTrack}`, `🕘 ${recentLine(t.recent)}`);
  if (t.noReply.length) {
    const more = t.noReply.length > TOP ? ` and ${t.noReply.length - TOP} more` : '';
    lines.push(`⏳ No reply yet, nothing due soon: ${t.noReply.slice(0, TOP).join(', ')}${more}`);
  }
  if (t.notJoined.length) lines.push(`🔗 ${t.notJoined.length} not joined yet: ${listNames(t.notJoined)}`);
  return lines.join('\n');
}

const NOTHING = 'No active assignments right now. Send me one to get started.';

/** The briefing. With more than one section, each gets its own block: they are never mixed. */
export async function composeDigest(env: Env, p: Principal, now: Date = new Date(), triage?: Triage): Promise<string> {
  const ids = teachingClassIds(p);
  if (ids.length < 2) return classDigest(env, p, now, triage);
  const blocks: { name: string; text: string }[] = [];
  for (const id of ids) {
    const teaching = p.teaching.filter((t) => t.classId === id);
    blocks.push({ name: teaching[0].className, text: await classDigest(env, { ...p, teaching }, now) });
  }
  if (blocks.every((b) => b.text === NOTHING)) return NOTHING;
  return blocks.map((b) => `━━ ${b.name} ━━\n${b.text === NOTHING ? 'Nothing open.' : b.text}`).join('\n\n');
}

/** One section's briefing. */
async function classDigest(env: Env, p: Principal, now: Date, triage?: Triage): Promise<string> {
  const classIds = teachingClassIds(p);
  const t = triage ?? (await buildTriage(env.DB, p, now));
  if (!t.total) return NOTHING;
  const list = digestList(t);
  if (!t.needsYou.length) return list;

  const names = await many<{ name: string }>(
    env.DB,
    `SELECT s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id IN (${marks(classIds.length)})`,
    ...classIds,
  );
  const top = t.needsYou.slice(0, TOP);
  const summary = await writeDigestSummary(env, {
    facts: top.map((x) => `${x.name}: ${x.items.map((i) => `${i.label} (${[i.title, i.due && `due ${i.due}`].filter(Boolean).join(', ')})`).join('; ')}`).join('\n'),
    namesInFacts: top.map((x) => x.name.split(' ')[0]),
    otherNames: names.map((n) => n.name.split(' ')[0]),
    actorUserId: p.user.id,
    schoolId: p.teaching[0]?.schoolId,
  });
  return summary ? `${summary}\n\n${list}` : list;
}

/** Morning push, once per teacher per school day. Run by the cron job, a few teachers a minute. */
export async function sendMorningDigests(env: Env, now: Date = new Date(), limit = 2) {
  const teachers = await many<UserRow & { timezone: string }>(
    env.DB,
    `SELECT DISTINCT u.*, sc.timezone FROM staff st JOIN users u ON u.id = st.user_id JOIN schools sc ON sc.id = st.school_id
      WHERE st.role = 'teacher'`,
  );
  const inWindow = teachers
    .map((teacher) => {
      const day = localDayKey(now, teacher.timezone);
      return { teacher, day, hour: localParts(now, teacher.timezone).hour, key: `digest:${teacher.id}:${day}` };
    })
    .filter((x) => x.hour >= POLICY.teacherDigestHour && x.hour < POLICY.teacherDigestHour + 3);
  if (!inWindow.length) return 0;

  // One query for who already has today's briefing, however many teachers there are.
  const days = [...new Set(inWindow.map((x) => x.day))];
  const done = new Set(
    (await many<{ dedupe_key: string }>(
      env.DB,
      `SELECT dedupe_key FROM outbox WHERE kind = 'digest' AND (${days.map(() => 'dedupe_key LIKE ?').join(' OR ')})`,
      ...days.map((day) => `digest:%:${day}`),
    )).map((r) => r.dedupe_key),
  );

  let handled = 0;
  for (const { teacher, key } of inWindow) {
    if (done.has(key) || handled >= limit) continue;
    const p = await loadPrincipal(env.DB, teacher);
    const schoolId = p.teaching[0]?.schoolId;
    if (!schoolId) continue;
    handled++;
    const t = await buildTriage(env.DB, p, now);
    if (!t.needsYou.length && !t.toReview.length && !t.notJoined.length) {
      // Nothing to say: leave a marker so we do not re-check every minute.
      await run(env.DB, `INSERT OR IGNORE INTO outbox (school_id, user_id, kind, dedupe_key, not_before, status, created_at) VALUES (?,?,'digest',?,?,'skipped',?)`,
        schoolId, teacher.id, key, nowIso(now), nowIso(now));
      continue;
    }
    await enqueue(env.DB, { schoolId, kind: 'digest', userId: teacher.id, dedupeKey: key, payload: { text: `☀️ Good morning.\n\n${await composeDigest(env, p, now, t)}` } });
  }
  return handled;
}
