/**
 * The accounts API, served by Cloudflare Pages Functions at /api/* (functions/api/[[path]].ts).
 *
 *   /api/auth/*            Better Auth: sign-up/email, sign-in/email, sign-out, get-session …
 *   GET   /api/health      { ok, accounts, passwordReset } — whether a database is bound and
 *                          whether reset emails can be sent (email.ts)
 *   GET   /api/me          the signed-in user and the guest ids they have claimed
 *   PATCH /api/me          { name } — change the display name
 *   GET   /api/settings    stored settings, or null
 *   PUT   /api/settings    replace stored settings
 *   GET   /api/games       newest-first summaries (?limit=1..200, default 50)
 *   GET   /api/games/:id   one full record
 *   PUT   /api/games/:id   store one finished game (idempotent)
 *   POST  /api/claim       { guestId, games, settings? } — attach a guest's history to the account
 *
 * Plain HTTP over D1: the correspondence-first decision (D7) means nothing here needs a
 * stateful host. Pure function of (request, env) so the tests drive it without a runtime.
 */

import type { GameRecord, GameSummary } from '@4wc/store';
import type { UserSettings } from '@4wc/ui-core';
import { makeAuth } from './auth.ts';
import type { Auth } from './auth.ts';
import type { D1Like } from './d1.ts';
import { emailSender } from './email.ts';
import type { EmailEnv } from './email.ts';
import { authSecret, ensureSchema } from './migrate.ts';
import {
  BadRequest, LIMITS, isValidId, parseGameRecord, parseName, parseSettings,
} from './records.ts';

export interface Env extends EmailEnv {
  DB?: D1Like;
  /** Optional: overrides the secret the database makes for itself (migrate.ts). */
  BETTER_AUTH_SECRET?: string;
}

interface Ctx {
  req: Request;
  url: URL;
  db: D1Like;
  auth: Auth;
  userId: string;
}

const json = (body: unknown, status = 200, headers: HeadersInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const error = (status: number, message: string): Response => json({ error: message }, status);

/** Read a JSON body, refusing anything over `max` bytes before parsing it. */
async function body(req: Request, max: number): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > max) throw new BadRequest('request body is too large');
  const text = await req.text();
  if (text.length > max) throw new BadRequest('request body is too large');
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest('request body is not JSON');
  }
}

/**
 * Cross-site request check for this API's own writes. Session cookies are SameSite=Lax, and a
 * JSON body forces a CORS preflight, but an explicit same-origin check costs nothing and does
 * not depend on either. Better Auth runs its own equivalent check for /api/auth/*.
 */
function sameOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get('origin');
  if (origin !== null) return origin === url.origin;
  const site = req.headers.get('sec-fetch-site');
  return site === null || site === 'same-origin';
}

interface GameRow {
  id: string; mode: string; seats: string; pgn4?: string; points: string; winners: string;
  endReason?: string; startedAt?: number; endedAt: number;
}

function toSummary(r: GameRow): GameSummary {
  return {
    id: r.id,
    mode: r.mode as GameSummary['mode'],
    seats: JSON.parse(r.seats),
    points: JSON.parse(r.points),
    winners: JSON.parse(r.winners),
    endedAtMs: r.endedAt,
  };
}

function toRecord(r: Required<GameRow>): GameRecord {
  return {
    ...toSummary(r),
    pgn4: r.pgn4,
    endReason: r.endReason,
    startedAtMs: r.startedAt,
  };
}

function insertGame(db: D1Like, userId: string, g: GameRecord, now: number) {
  // INSERT OR IGNORE: a game is immutable once finished, so a retry or a second claim of the
  // same history is a no-op rather than an error or a silent overwrite.
  return db.prepare(
    `insert or ignore into "game" ("userId","id","mode","seats","pgn4","points","winners","endReason","startedAt","endedAt","createdAt")
     values (?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(
    userId, g.id, g.mode, JSON.stringify(g.seats), g.pgn4, JSON.stringify(g.points),
    JSON.stringify(g.winners), g.endReason, Math.round(g.startedAtMs), Math.round(g.endedAtMs), now,
  );
}

async function me(c: Ctx): Promise<Response> {
  const user = await c.db.prepare('select "id","name","email" from "user" where "id" = ?')
    .bind(c.userId).first<{ id: string; name: string; email: string }>();
  if (user === null) return error(401, 'not signed in');
  const guests = await c.db.prepare(
    'select "guestId" from "claimed_guest" where "userId" = ? order by "claimedAt"',
  ).bind(c.userId).all<{ guestId: string }>();
  return json({ user, guestIds: guests.results.map((g) => g.guestId) });
}

async function rename(c: Ctx): Promise<Response> {
  const b = await body(c.req, 1024);
  const name = parseName((b as { name?: unknown })?.name);
  await c.auth.api.updateUser({ headers: c.req.headers, body: { name } });
  return me(c);
}

async function getSettings(c: Ctx): Promise<Response> {
  const row = await c.db.prepare('select "settings" from "user_settings" where "userId" = ?')
    .bind(c.userId).first<{ settings: string }>();
  return json({ settings: row === null ? null : parseSettings(JSON.parse(row.settings)) });
}

async function putSettings(c: Ctx): Promise<Response> {
  const settings = parseSettings(await body(c.req, LIMITS.settingsBody));
  await upsertSettings(c.db, c.userId, settings, Date.now()).run();
  return json({ settings });
}

function upsertSettings(db: D1Like, userId: string, s: UserSettings, now: number) {
  return db.prepare(
    `insert into "user_settings" ("userId","settings","updatedAt") values (?,?,?)
     on conflict ("userId") do update set "settings" = excluded."settings", "updatedAt" = excluded."updatedAt"`,
  ).bind(userId, JSON.stringify(s), now);
}

async function listGames(c: Ctx): Promise<Response> {
  const raw = Number(c.url.searchParams.get('limit') ?? '50');
  const limit = Number.isInteger(raw) ? Math.min(Math.max(raw, 1), 200) : 50;
  const rows = await c.db.prepare(
    `select "id","mode","seats","points","winners","endedAt" from "game"
     where "userId" = ? order by "endedAt" desc, "id" desc limit ?`,
  ).bind(c.userId, limit).all<GameRow>();
  const count = await c.db.prepare('select count(*) as n from "game" where "userId" = ?')
    .bind(c.userId).first<number>('n');
  return json({ games: rows.results.map(toSummary), count: count ?? 0 });
}

async function getGame(c: Ctx, id: string): Promise<Response> {
  const row = await c.db.prepare('select * from "game" where "userId" = ? and "id" = ?')
    .bind(c.userId, id).first<Required<GameRow>>();
  return row === null ? error(404, 'no such game') : json({ game: toRecord(row) });
}

async function putGame(c: Ctx, id: string): Promise<Response> {
  const record = parseGameRecord(await body(c.req, LIMITS.gameBody));
  if (record.id !== id) throw new BadRequest('game id does not match the URL');
  const r = await insertGame(c.db, c.userId, record, Date.now()).run();
  return json({ stored: r.meta.changes > 0 }, r.meta.changes > 0 ? 201 : 200);
}

/**
 * Claim a guest's local history for this account.
 *
 * Idempotent and safe to retry: the guest id is recorded once, games already stored are
 * skipped, and settings are only taken from the guest when the account has none yet (an
 * account that already chose its settings on another device keeps them).
 */
async function claim(c: Ctx): Promise<Response> {
  const b = await body(c.req, LIMITS.claimBody);
  if (b === null || typeof b !== 'object') throw new BadRequest('claim must be an object');
  const { guestId, games, settings } = b as Record<string, unknown>;
  if (!isValidId(guestId) || !guestId.startsWith('guest-')) throw new BadRequest('guestId is invalid');
  if (!Array.isArray(games)) throw new BadRequest('games must be an array');
  if (games.length > LIMITS.claimGames) {
    throw new BadRequest(`at most ${LIMITS.claimGames} games per claim`);
  }
  const records = games.map((g, i) => {
    try {
      return parseGameRecord(g);
    } catch (e) {
      throw new BadRequest(`games[${i}]: ${(e as Error).message}`);
    }
  });
  const guestSettings = settings === undefined || settings === null ? null : parseSettings(settings);

  const owner = await c.db.prepare('select "userId" from "claimed_guest" where "guestId" = ?')
    .bind(guestId).first<string>('userId');
  if (owner !== null && owner !== c.userId) {
    return error(409, 'this guest history already belongs to another account');
  }

  const now = Date.now();
  const stmts = [
    c.db.prepare(
      'insert or ignore into "claimed_guest" ("guestId","userId","claimedAt") values (?,?,?)',
    ).bind(guestId, c.userId, now),
    ...records.map((g) => insertGame(c.db, c.userId, g, now)),
  ];
  if (guestSettings !== null) {
    stmts.push(c.db.prepare(
      'insert or ignore into "user_settings" ("userId","settings","updatedAt") values (?,?,?)',
    ).bind(c.userId, JSON.stringify(guestSettings), now));
  }
  // One batch: D1 runs it as a single transaction, so a claim lands whole or not at all.
  const results = await c.db.batch(stmts);
  const stored = results.slice(1, 1 + records.length).filter((r) => r.meta.changes > 0).length;
  return json({ guestId, stored, skipped: records.length - stored });
}

async function route(c: Ctx, method: string, parts: string[]): Promise<Response> {
  const [head, id] = parts;
  if (head === 'me' && parts.length === 1) {
    if (method === 'GET') return me(c);
    if (method === 'PATCH') return rename(c);
  }
  if (head === 'settings' && parts.length === 1) {
    if (method === 'GET') return getSettings(c);
    if (method === 'PUT') return putSettings(c);
  }
  if (head === 'games' && parts.length === 1 && method === 'GET') return listGames(c);
  if (head === 'games' && parts.length === 2) {
    if (!isValidId(id)) return error(400, 'game id is invalid');
    if (method === 'GET') return getGame(c, id);
    if (method === 'PUT') return putGame(c, id);
  }
  if (head === 'claim' && parts.length === 1 && method === 'POST') return claim(c);
  return error(parts.length > 0 && ['me', 'settings', 'games', 'claim'].includes(head) ? 405 : 404,
    'not found');
}

export async function handle(
  req: Request, env: Env, waitUntil?: (task: Promise<unknown>) => void,
): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const configured = env.DB !== undefined;

  const sendEmail = emailSender(env);
  if (path === '/api/health') {
    return json({ ok: true, accounts: configured, passwordReset: configured && sendEmail !== null });
  }
  if (!path.startsWith('/api/')) return error(404, 'not found');
  if (!configured) return error(503, 'accounts are not set up on this deployment yet');

  const db = env.DB!;
  await ensureSchema(db);
  const auth = makeAuth(
    { DB: db, BETTER_AUTH_SECRET: await authSecret(db, env.BETTER_AUTH_SECRET), sendEmail, waitUntil },
    url.origin,
  );
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return auth.handler(req);

  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req, url)) {
    return error(403, 'cross-site request refused');
  }

  const session = await auth.api.getSession({ headers: req.headers });
  if (session === null) return error(401, 'not signed in');

  const parts = path.slice('/api/'.length).split('/').map(decodeURIComponent);
  try {
    return await route({ req, url, db, auth, userId: session.user.id }, method, parts);
  } catch (e) {
    if (e instanceof BadRequest) return error(400, e.message);
    throw e;
  }
}
