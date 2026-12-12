// The chapter or topic of a task, if its teacher said. Optional everywhere: a task without one is compared by its title alone.
// It lives in its own small table (made on first use), so a task is never blocked on it and nothing else had to change.

import { many, marks } from '../lib/db';
import { ensureTopics } from '../schema';

export const TOPIC_MAX = 60;
const clean = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, TOPIC_MAX);

/** Sets the topic of a task, or clears it when it is empty. */
export async function setTopic(db: D1Database, assignmentId: number, topic: string | null | undefined): Promise<void> {
  const text = clean(topic);
  if (!text && topic === undefined) return;
  await ensureTopics(db);
  await (text
    ? db.prepare(`INSERT INTO assignment_topics (assignment_id, topic) VALUES (?, ?) ON CONFLICT(assignment_id) DO UPDATE SET topic = excluded.topic`).bind(assignmentId, text)
    : db.prepare(`DELETE FROM assignment_topics WHERE assignment_id = ?`).bind(assignmentId)).run();
}

/** The topics of these tasks (only those that have one). */
export async function topicsOf(db: D1Database, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  await ensureTopics(db);
  const rows = await many<{ assignment_id: number; topic: string }>(
    db, `SELECT assignment_id, topic FROM assignment_topics WHERE assignment_id IN (${marks(ids.length)})`, ...ids);
  return new Map(rows.map((r) => [r.assignment_id, r.topic]));
}
