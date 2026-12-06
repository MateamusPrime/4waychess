/**
 * Test harness: the real API handler over a migrated in-memory D1, plus a browser-like fetch
 * per "device" that keeps its own cookies and sends the site's Origin on writes.
 */

import { ARMIES, FFA_RULES, Game, serializeFen4, writePgn4 } from '@4wc/engine';
import type { GameRecord } from '@4wc/store';
import { handle } from '../src/handler.ts';
import type { Env } from '../src/handler.ts';
import { applyMigrations, sqliteD1 } from './sqlite-d1.ts';

export const ORIGIN = 'http://localhost:8788';
export const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

export function server(env: Partial<Env> = {}) {
  const d1 = sqliteD1();
  applyMigrations(d1);
  const fullEnv: Env = { DB: d1, BETTER_AUTH_SECRET: SECRET, ...env };
  return { d1, env: fullEnv };
}

export type TestFetch = ((path: string, init?: RequestInit) => Promise<Response>) & {
  cookies: Map<string, string>;
};

/** A fetch bound to one browser: its own cookie jar, same-origin by default. */
export function device(env: Env, opts: { origin?: string } = {}): TestFetch {
  const cookies = new Map<string, string>();
  const fn = (async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') headers.set('origin', opts.origin ?? ORIGIN);
    if (cookies.size > 0) {
      headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const res = await handle(new Request(ORIGIN + path, { ...init, headers }), env);
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '';
      if (expired) cookies.delete(name);
      else cookies.set(name, value);
    }
    return res;
  }) as TestFetch;
  fn.cookies = cookies;
  return fn;
}

export const jsonInit = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** A deterministic random game, played through the engine. */
export function playGame(plies: number, seed: number): Game {
  let s = seed >>> 0 || 1;
  const rnd = (n: number): number => {
    s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0;
    return s % n;
  };
  const g = Game.create(FFA_RULES);
  g.startingFen = serializeFen4(g.pos);
  for (let i = 0; i < plies && !g.result().over; i++) {
    const ms = g.legalMoves();
    if (ms.length === 0) break;
    g.play(ms[rnd(ms.length)]);
  }
  return g;
}

export function record(id: string, opts: { seed?: number; plies?: number; profileId?: string; endedAtMs?: number } = {}): GameRecord {
  const g = playGame(opts.plies ?? 40, opts.seed ?? 7);
  return {
    id,
    mode: g.rules.mode,
    seats: ARMIES.map((a) => ({
      army: a,
      profileId: a === 'red' ? (opts.profileId ?? 'guest-abc') : null,
      bot: a === 'red' ? null : 'opportunist',
      status: g.pos.status[a],
    })),
    pgn4: writePgn4(g, { Event: 'Test' }),
    points: { ...g.pos.points },
    winners: [...g.result().winners],
    endReason: g.result().reason,
    startedAtMs: 1_000,
    endedAtMs: opts.endedAtMs ?? 2_000,
  };
}

export const RESET_ENV = { RESEND_API_KEY: 're_test_key', EMAIL_FROM: '4-Way Chess <noreply@example.com>' };

export interface SentEmail {
  authorization: string | null;
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
}

/**
 * Stand in for the email service: replaces the global fetch (which only email.ts uses on the
 * server) and records each message sent to Resend. `status` makes the service refuse.
 */
export function mailbox(opts: { status?: number } = {}) {
  const sent: SentEmail[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== 'https://api.resend.com/emails') throw new Error(`unexpected fetch to ${url}`);
    const b = JSON.parse(String(init.body));
    sent.push({ authorization: new Headers(init.headers).get('authorization'), ...b });
    const status = opts.status ?? 200;
    return new Response(JSON.stringify(status === 200 ? { id: `msg-${sent.length}` } : { message: 'nope' }), { status });
  }) as typeof fetch;
  return {
    sent,
    /** The reset token in the newest email's link. */
    lastToken(): string {
      const m = /#reset=([A-Za-z0-9_-]+)/.exec(sent.at(-1)?.text ?? '');
      if (m === null) throw new Error('no reset link was sent');
      return m[1]!;
    },
    restore() {
      globalThis.fetch = real;
    },
  };
}
