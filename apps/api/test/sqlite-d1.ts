/**
 * A Cloudflare D1 binding over Node's built-in SQLite, for tests.
 *
 * D1 is SQLite, so the same SQL and the same migration files run here and in production. Only
 * the surface the code under test touches is implemented: prepare/bind/first/all/run/raw,
 * batch and exec. Better Auth detects D1 by exactly that shape (prepare + batch + exec) and
 * drives it through its D1 dialect, so these tests exercise the production code path rather
 * than a different adapter.
 */

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Like, D1Result, D1Stmt } from '../src/d1.ts';

type Value = null | number | bigint | string | Uint8Array;

function toSqlite(v: unknown): Value {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (
    typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string'
    || v instanceof Uint8Array
  ) return v;
  return JSON.stringify(v);
}

const READS = /^\s*(select|with|pragma)\b/i;

export function sqliteD1(path = ':memory:'): D1Like & { sqlite: DatabaseSync } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');

  function exec<T>(sql: string, params: Value[]): D1Result<T> {
    if (READS.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = db.prepare(sql).all(...params).map((r) => ({ ...r })) as T[];
      return { results: rows, success: true, meta: { changes: 0, last_row_id: 0 } };
    }
    const r = db.prepare(sql).run(...params);
    return {
      results: [], success: true,
      meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) },
    };
  }

  let queue: Promise<unknown> = Promise.resolve();

  function stmt(sql: string, params: Value[] = []): D1Stmt {
    return {
      bind: (...values: unknown[]) => stmt(sql, values.map(toSqlite)),
      async first<T>(column?: string): Promise<T | null> {
        const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
        if (row === undefined) return null;
        return (column === undefined ? { ...row } : row[column]) as T;
      },
      all: async <T>() => exec<T>(sql, params),
      run: async <T>() => exec<T>(sql, params),
      async raw<T>(): Promise<T[]> {
        const s = db.prepare(sql);
        s.setReturnArrays(true);
        return s.all(...params) as T[];
      },
    };
  }

  return {
    sqlite: db,
    prepare: (sql: string) => stmt(sql),
    batch<T>(stmts: D1Stmt[]): Promise<D1Result<T>[]> {
      // D1 runs a batch as one implicit transaction, all or nothing, one batch at a time.
      const run = queue.then(async () => {
        db.exec('BEGIN');
        try {
          const out: D1Result<T>[] = [];
          for (const s of stmts) out.push(await s.all<T>());
          db.exec('COMMIT');
          return out;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}

export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', '..', 'migrations');

/** Apply every file in migrations/, in name order: what `wrangler d1 migrations apply` runs. */
/**
 * Apply migrations/*.sql the way `wrangler d1 migrations apply` does: each file, then a row in
 * wrangler's d1_migrations table (its exact DDL), so the API's self-migration sees them done.
 */
export function applyMigrations(d1: { sqlite: DatabaseSync }): string[] {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  d1.sqlite.exec(`CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`);
  for (const f of files) {
    d1.sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    d1.sqlite.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
  }
  return files;
}

/** Another binding object over the same database, as a new isolate would see it (no caches). */
export function sqliteD1Like(d1: ReturnType<typeof sqliteD1>): D1Like {
  return { prepare: d1.prepare, batch: d1.batch, exec: d1.exec };
}
