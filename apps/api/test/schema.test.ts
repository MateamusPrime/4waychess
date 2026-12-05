import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { getMigrations } from 'better-auth/db/migration';
import { makeAuth } from '../src/auth.ts';
import { applyMigrations, sqliteD1 } from './sqlite-d1.ts';
import { SECRET } from './harness.ts';
import { readFileSync } from 'node:fs';
import { embeddedSource } from './embed-migrations.ts';
import { statements } from '../src/migrate.ts';

/**
 * The committed migrations are what production runs (the API applies them itself). Better
 * Auth's schema is generated from its config, so an upgrade or a config change (a plugin, a new
 * field) can need tables the migrations do not create. This fails the build when that happens,
 * instead of sign-in failing in production.
 */
describe('migrations match what Better Auth expects', () => {
  test('after applying migrations/, Better Auth has nothing left to create or add', async () => {
    const d1 = sqliteD1();
    const files = applyMigrations(d1);
    assert.ok(files.length > 0, 'no migration files found');
    const auth = makeAuth({ DB: d1, BETTER_AUTH_SECRET: SECRET }, 'http://localhost');
    const { toBeCreated, toBeAdded } = await getMigrations(auth.options);
    assert.deepEqual(toBeCreated.map((t) => t.table), [], 'tables Better Auth wants but migrations lack');
    assert.deepEqual(
      toBeAdded.map((t) => `${t.table}: ${Object.keys(t.fields).join(', ')}`), [],
      'columns Better Auth wants but migrations lack — run node apps/api/test/gen-schema.ts',
    );
  });

  test('migration files are numbered and applied in order', () => {
    const d1 = sqliteD1();
    const files = applyMigrations(d1);
    for (const f of files) assert.match(f, /^\d{4}_[a-z0-9_]+\.sql$/);
  });

  test('the API embeds exactly the migration files', () => {
    const current = readFileSync(new URL('../src/migrations.ts', import.meta.url), 'utf8');
    assert.equal(current, embeddedSource(), 'run node apps/api/test/embed-migrations.ts');
  });

  test('statement splitting drops comments and empty pieces', () => {
    assert.deepEqual(statements('-- a; comment\ncreate table a (x int);\n\n-- b\ncreate index i on a (x);\n'),
      ['create table a (x int)', 'create index i on a (x)']);
  });
});
