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
import { resetEmail, resetLink } from './email.ts';
import type { SendEmail } from './email.ts';
import { hashPassword, verifyPassword } from './password.ts';

export interface AuthEnv {
  DB: D1Like;
  BETTER_AUTH_SECRET: string;
  /** When present, password reset is on and its links go out through this (email.ts). */
  sendEmail?: SendEmail | null;
  /**
   * The runtime's waitUntil. When given, a reset email is sent after the response goes out, so
   * the reply takes the same time whether or not the address has an account.
   */
  waitUntil?: (task: Promise<unknown>) => void;
}

/** One hour, matching what the email tells the player. */
export const RESET_TOKEN_SECONDS = 60 * 60;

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
      // Password reset: only wired up when an email sender is configured. Without it Better
      // Auth answers /request-password-reset with RESET_PASSWORD_DISABLED.
      ...(env.sendEmail ? {
        resetPasswordTokenExpiresIn: RESET_TOKEN_SECONDS,
        // A reset signs the account out everywhere, so a stolen session dies with the old password.
        revokeSessionsOnPasswordReset: true,
        sendResetPassword: async ({ user, token }: { user: { email: string }; token: string }) => {
          const send = env.sendEmail!;
          try {
            await send(resetEmail(user.email, resetLink(origin, token)));
          } catch (e) {
            // The reply must not depend on whether the address has an account, so a failed
            // send is logged (visible in the Pages function logs) rather than surfaced.
            console.error('password reset email failed:', e instanceof Error ? e.message : e);
          }
        },
      } : {}),
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // extend the expiry at most once a day
    },
    // Counted in D1 rather than isolate memory: Workers isolates are many and short-lived, so
    // an in-memory counter would let password guessing spread across them.
    rateLimit: { enabled: true, storage: 'database' },
    advanced: {
      ...(env.waitUntil ? { backgroundTasks: { handler: env.waitUntil } } : {}),
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] },
    },
  });
}

export type Auth = ReturnType<typeof makeAuth>;
