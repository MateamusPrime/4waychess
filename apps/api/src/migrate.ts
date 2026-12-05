/**
 * Self-applying schema. On the first API request an isolate serves, the migrations embedded in
 * migrations.ts (generated from migrations/*.sql) that the database lacks are applied, each in
 * one atomic batch, and recorded in wrangler's own `d1_migrations` table in wrangler's format.
 * So a fresh D1 database needs no manual step, and `wrangler d1 migrations apply` stays in
 * agreement if it is ever run by hand.
 *
 * The session-signing secret comes from BETTER_AUTH_SECRET when the deployment sets one, and
 * otherwise from a random value made once and kept in the database (0002_app_secret.sql), so a
 * deployment needs no secret configured by hand either.
 */

import type { D1Like } from './d1.ts';
import { MIGRATIONS } from './migrations.ts';

/** Exactly wrangler's DDL for its migrations table, so both agree on what is applied. */
const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`;

/** Split a migration file into statements: drop `--` comment lines, split on `;`. */
export function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

async function applied(db: D1Like): Promise<Set<string>> {
  const r = await db.prepare('SELECT name FROM "d1_migrations"').all<{ name: string }>();
  return new Set(r.results.map((row) => row.name));
}

async function migrate(db: D1Like): Promise<void> {
  await db.prepare(MIGRATIONS_TABLE).run();
  // Two isolates may race on a fresh database; the loser's batch rolls back whole (the
  // migration's name is UNIQUE), and it re-reads what the winner applied.
  for (let attempt = 0; ; attempt++) {
    const done = await applied(db);
    const pending = MIGRATIONS.filter((m) => !done.has(m.name));
    if (pending.length === 0) return;
    try {
      for (const m of pending) {
        await db.batch([
          ...statements(m.sql).map((s) => db.prepare(s)),
          db.prepare('INSERT INTO "d1_migrations" (name) VALUES (?)').bind(m.name),
        ]);
      }
      return;
    } catch (e) {
      if (attempt >= 2) throw e;
    }
  }
}

const schemaReady = new WeakMap<D1Like, Promise<void>>();

/** Apply any missing migrations, once per database binding per isolate. */
export function ensureSchema(db: D1Like): Promise<void> {
  let p = schemaReady.get(db);
  if (p === undefined) {
    p = migrate(db).catch((e: unknown) => {
      schemaReady.delete(db);
      throw e;
    });
    schemaReady.set(db, p);
  }
  return p;
}

const SECRET_NAME = 'better_auth';
const secrets = new WeakMap<D1Like, Promise<string>>();

function randomHex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

async function storedSecret(db: D1Like): Promise<string> {
  // INSERT OR IGNORE then read back: concurrent first requests all end up with the one winner.
  await db.prepare('INSERT OR IGNORE INTO "app_secret" (name, value) VALUES (?, ?)')
    .bind(SECRET_NAME, randomHex(32)).run();
  const row = await db.prepare('SELECT value FROM "app_secret" WHERE name = ?')
    .bind(SECRET_NAME).first<{ value: string }>();
  if (row === null) throw new Error('app secret could not be stored');
  return row.value;
}

/** The deployment's secret if it set a strong one, otherwise the database's own. */
export function authSecret(db: D1Like, configured: string | undefined): Promise<string> {
  if (typeof configured === 'string' && configured.length >= 32) return Promise.resolve(configured);
  let p = secrets.get(db);
  if (p === undefined) {
    p = storedSecret(db).catch((e: unknown) => {
      secrets.delete(db);
      throw e;
    });
    secrets.set(db, p);
  }
  return p;
}
