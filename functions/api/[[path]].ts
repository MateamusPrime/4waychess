/**
 * Cloudflare Pages Function: every request under /api/* goes to the accounts API (apps/api).
 *
 * Pages builds this file automatically because it sits in functions/ at the project root.
 * Bindings come from wrangler.toml (the D1 database as DB) and the BETTER_AUTH_SECRET secret.
 * Until both exist the API answers 503 and the rest of the site works as before.
 */

import { handle } from '@4wc/api';
import type { Env } from '@4wc/api';

export const onRequest = (context: { request: Request; env: Env }): Promise<Response> =>
  handle(context.request, context.env);
