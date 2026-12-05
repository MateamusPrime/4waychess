/**
 * @4wc/api — the accounts backend (ARCHITECTURE.md D4/D5): Better Auth plus profile, settings
 * and game history on Cloudflare D1, served by Pages Functions (functions/api/[[path]].ts).
 */

export { handle } from './handler.ts';
export type { Env } from './handler.ts';
export type { D1Like, D1Result, D1Stmt } from './d1.ts';
export { makeAuth } from './auth.ts';
export { hashPassword, verifyPassword, PBKDF2_ITERATIONS } from './password.ts';
export { LIMITS, parseGameRecord } from './records.ts';
