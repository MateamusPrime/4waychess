/**
 * Cloudflare Pages Function: every request under /api/* goes to the accounts API (apps/api).
 *
 * Pages builds this file automatically because it sits in functions/ at the project root.
 * Bindings come from wrangler.toml (the D1 database as DB). Without it the API answers 503
 * and the rest of the site works as before. Password reset also needs the RESEND_API_KEY and
 * EMAIL_FROM secrets (apps/api/src/email.ts); without them it stays off.
 */

import { handle } from '@4wc/api';
import type { Env } from '@4wc/api';

export const onRequest = (context: {
  request: Request; env: Env; waitUntil(task: Promise<unknown>): void;
}): Promise<Response> => handle(context.request, context.env, (t) => context.waitUntil(t));
