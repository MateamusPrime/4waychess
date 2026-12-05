/**
 * Better Auth on Cloudflare D1 (ARCHITECTURE.md D4/D5).
 *
 * Built per request because Pages Functions only hand over the D1 binding and secrets inside a
 * request. The base URL is the request's own origin, so production, preview deployments and
 * local dev all work without configuration, and Better Auth's origin check then trusts only
 * the site itself.
 */

import { betterAuth } from 'better-auth';
import type { D1Like } from './d1.ts';
import { hashPassword, verifyPassword } from './password.ts';

export interface AuthEnv {
  DB: D1Like;
  BETTER_AUTH_SECRET: string;
}

export function makeAuth(env: AuthEnv, origin: string) {
  return betterAuth({
    appName: '4-Way Chess',
    database: env.DB as never,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: origin,
    basePath: '/api/auth',
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: { hash: (p: string) => hashPassword(p), verify: verifyPassword },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // extend the expiry at most once a day
    },
    // Counted in D1 rather than isolate memory: Workers isolates are many and short-lived, so
    // an in-memory counter would let password guessing spread across them.
    rateLimit: { enabled: true, storage: 'database' },
    advanced: {
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] },
    },
  });
}

export type Auth = ReturnType<typeof makeAuth>;
