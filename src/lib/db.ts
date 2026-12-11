// Thin helpers over D1. Always parameterised; never string-concatenate user input into SQL.

export const nowIso = (d: Date = new Date()) => d.toISOString();

export async function one<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

export async function many<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...params).all<T>()).results;
}

/** Returns the number of rows changed, which is how we detect "someone already did this". */
export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  return (await db.prepare(sql).bind(...params).run()).meta.changes;
}

export const marks = (n: number) => Array(n).fill('?').join(',');

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string) {
  await run(
    db,
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

/** Every setting whose key starts with `prefix`. A range on the key, so it uses the primary-key index. */
export async function settingsWithPrefix(db: D1Database, prefix: string): Promise<{ key: string; value: string }[]> {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return many(db, 'SELECT key, value FROM settings WHERE key >= ? AND key < ?', prefix, end);
}
