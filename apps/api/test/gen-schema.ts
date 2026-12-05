/**
 * Prints the SQL Better Auth wants for this config, against an empty database.
 *
 * Used to write migrations/0001_accounts.sql, and by the schema test to prove the committed
 * migrations still match what Better Auth expects after an upgrade. Run:
 *   node apps/api/test/gen-schema.ts
 */

import { getMigrations } from 'better-auth/db/migration';
import { makeAuth } from '../src/auth.ts';
import { sqliteD1 } from './sqlite-d1.ts';

const d1 = sqliteD1();
const auth = makeAuth({ DB: d1, BETTER_AUTH_SECRET: 'x'.repeat(32) }, 'http://localhost');
const m = await getMigrations(auth.options);
console.log(await m.compileMigrations());
