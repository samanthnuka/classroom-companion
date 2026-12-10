// The briefing a teacher gets in chat: a model-written opening line over a rule-built list.
// If the model is down or says something it should not, the list stands on its own.

import type { Env } from '../env';
import { many, marks, nowIso, run } from '../lib/db';
import { localDayKey, localParts } from '../lib/time';
import { writeDigestSummary } from '../llm/understand';
import { enqueue } from '../messaging/outbox';
import { POLICY } from '../policy';
import { loadPrincipal, teachingClassIds, type Principal, type UserRow } from './access';
import { buildTriage, type Triage } from './triage';

const TOP = 6;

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
    lines.push('Nobody needs chasing right now. 🎉');
  }
  lines.push('', `📥 To review: ${t.toReview.length}   ✅ On track: ${t.onTrack}`);
  return lines.join('\n');
}

export async function composeDigest(env: Env, p: Principal, now: Date = new Date()): Promise<string> {
  const classIds = teachingClassIds(p);
  const t = await buildTriage(env.DB, classIds, now);
  if (!t.total) return 'No active assignments right now. Send me one to get started.';
  const list = digestList(t);
  if (!t.needsYou.length) return list;

  const names = await many<{ name: string }>(
    env.DB,
    `SELECT s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id IN (${marks(classIds.length)})`,
    ...classIds,
  );
  const top = t.needsYou.slice(0, TOP);
  const summary = await writeDigestSummary(env, {
    facts: top.map((x) => `${x.name}: ${x.items.map((i) => `${i.label} (${i.title}, due ${i.due})`).join('; ')}`).join('\n'),
    namesInFacts: top.map((x) => x.name.split(' ')[0]),
    otherNames: names.map((n) => n.name.split(' ')[0]),
    actorUserId: p.user.id,
    schoolId: p.teaching[0]?.schoolId,
  });
  return summary ? `${summary}\n\n${list}` : list;
}

/** Morning push, once per teacher per school day. Run by the cron job. */
export async function sendMorningDigests(env: Env, now: Date = new Date(), limit = 3) {
  const teachers = await many<UserRow & { timezone: string }>(
    env.DB,
    `SELECT DISTINCT u.*, sc.timezone FROM staff st JOIN users u ON u.id = st.user_id JOIN schools sc ON sc.id = st.school_id
      WHERE st.role = 'teacher'`,
  );
  let sent = 0;
  for (const teacher of teachers) {
    const hour = localParts(now, teacher.timezone).hour;
    if (hour < POLICY.teacherDigestHour || hour >= POLICY.teacherDigestHour + 3 || sent >= limit) continue;
    const key = `digest:${teacher.id}:${localDayKey(now, teacher.timezone)}`;
    const done = await many(env.DB, 'SELECT id FROM outbox WHERE dedupe_key = ?', key);
    if (done.length) continue;

    const p = await loadPrincipal(env.DB, teacher);
    const t = await buildTriage(env.DB, teachingClassIds(p), now);
    const schoolId = p.teaching[0]?.schoolId;
    if (!schoolId) continue;
    if (!t.needsYou.length && !t.toReview.length) {
      // Nothing to say: leave a marker so we do not re-check every minute.
      await run(env.DB, `INSERT OR IGNORE INTO outbox (school_id, user_id, kind, dedupe_key, not_before, status, created_at) VALUES (?,?,'digest',?,?,'skipped',?)`,
        schoolId, teacher.id, key, nowIso(now), nowIso(now));
      continue;
    }
    await enqueue(env.DB, { schoolId, kind: 'digest', userId: teacher.id, dedupeKey: key, payload: { text: `☀️ Good morning.\n\n${await composeDigest(env, p, now)}` } });
    sent++;
  }
  return sent;
}
