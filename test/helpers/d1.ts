// A D1-compatible database over Node's built-in SQLite, so tests run the real SQL.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface Stats {
  queries: number;
  /** When set, the start of each counted statement is pushed here (for finding what a heavy request spends its queries on). */
  trace?: string[];
}

const head = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 110);

class Statement {
  constructor(private db: DatabaseSync, private stats: Stats, private sql: string, private params: SQLInputValue[] = []) {}

  bind(...values: unknown[]) {
    const params = values.map((v) => {
      // D1 rejects undefined; fail the same way here so tests catch it.
      if (v === undefined) throw new Error(`D1_TYPE_ERROR: undefined bound in: ${this.sql}`);
      return (typeof v === 'boolean' ? Number(v) : v) as SQLInputValue;
    });
    return new Statement(this.db, this.stats, this.sql, params);
  }

  async first<T>() {
    this.stats.queries++;
    this.stats.trace?.push(head(this.sql));
    return (this.db.prepare(this.sql).get(...this.params) ?? null) as T | null;
  }
  async all<T>() {
    this.stats.queries++;
    this.stats.trace?.push(head(this.sql));
    return this.execute<T>();
  }
  async run() {
    this.stats.queries++;
    this.stats.trace?.push(head(this.sql));
    return this.execute();
  }

  /** Runs without counting, for use inside batch(). Rows are returned like D1 does. */
  execute<T>() {
    const statement = this.db.prepare(this.sql);
    if (statement.columns().length) {
      const results = statement.all(...this.params) as T[];
      const changes = /^\s*(insert|update|delete)/i.test(this.sql) ? results.length : 0;
      return { success: true, results, meta: { changes, last_row_id: 0 } };
    }
    const r = statement.run(...this.params);
    return { success: true, results: [] as T[], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export function createD1(stats: Stats = { queries: 0 }): D1Database {
  const db = new DatabaseSync(':memory:');
  return {
    prepare: (sql: string) => new Statement(db, stats, sql),
    async batch(statements: Statement[]) {
      stats.queries++;
      stats.trace?.push(`BATCH of ${statements.length}: ${statements.map((s) => head((s as any).sql).slice(0, 40)).slice(0, 3).join(' | ')}`);
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => s.execute());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as D1Database;
}
