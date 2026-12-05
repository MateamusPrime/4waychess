/**
 * Validation for what clients send. Everything here is untrusted input.
 *
 * Game records are checked for shape, size and a well-formed PGN4 header. They are local
 * hotseat and bot games reported by the client, so the server stores them as history; online
 * games (Phase 4) will be validated move by move on the server instead.
 */

import { ARMIES } from '@4wc/engine';
import type { Army } from '@4wc/engine';
import { normalizeSettings } from '@4wc/ui-core';
import type { UserSettings } from '@4wc/ui-core';
import type { GameRecord, SeatRecord } from '@4wc/store';

export const LIMITS = {
  /** One PGN4. A long four-player game is a few KB; this is generous. */
  pgn4Bytes: 256 * 1024,
  /** Games in one claim. Matches the local adapter's default retention cap. */
  claimGames: 200,
  /** Request bodies. */
  gameBody: 300 * 1024,
  claimBody: 8 * 1024 * 1024,
  settingsBody: 4 * 1024,
  /** Display names, matching the local adapter. */
  name: 40,
} as const;

const ID = /^[A-Za-z0-9._:-]{1,80}$/;
/** ArmyStatus values (packages/engine/src/types.ts). */
const STATUSES: ReadonlySet<string> = new Set([
  'active', 'checkmated', 'stalemated', 'resigned', 'timeout', 'captured',
]);

export class BadRequest extends Error {}

function fail(msg: string): never {
  throw new BadRequest(msg);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const isArmy = (v: unknown): v is Army => typeof v === 'string' && (ARMIES as readonly string[]).includes(v);

const finite = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fail(`${what} must be a number`);

const shortStr = (v: unknown, what: string, max = 80): string =>
  typeof v === 'string' && v.length <= max ? v : fail(`${what} must be a string of at most ${max} characters`);

export function isValidId(v: unknown): v is string {
  return typeof v === 'string' && ID.test(v);
}

function seat(v: unknown, i: number): SeatRecord {
  if (!isObj(v)) fail(`seats[${i}] must be an object`);
  if (!isArmy(v.army)) fail(`seats[${i}].army is not an army`);
  const profileId = v.profileId === null ? null : isValidId(v.profileId) ? v.profileId : fail(`seats[${i}].profileId is invalid`);
  const bot = v.bot === null ? null : shortStr(v.bot, `seats[${i}].bot`, 40);
  const status = typeof v.status === 'string' && STATUSES.has(v.status) ? v.status : fail(`seats[${i}].status is invalid`);
  return { army: v.army, profileId, bot, status: status as SeatRecord['status'] };
}

/** Parse and check one game record. Throws BadRequest with a reason. */
export function parseGameRecord(v: unknown): GameRecord {
  if (!isObj(v)) fail('game must be an object');
  if (!isValidId(v.id)) fail('game id is invalid');
  if (v.mode !== 'ffa' && v.mode !== 'teams') fail('mode must be ffa or teams');
  if (!Array.isArray(v.seats) || v.seats.length !== ARMIES.length) fail('seats must list all four armies');
  const seats = v.seats.map(seat);
  if (new Set(seats.map((s) => s.army)).size !== ARMIES.length) fail('seats must list each army once');

  if (typeof v.pgn4 !== 'string' || v.pgn4.length === 0) fail('pgn4 is required');
  if (v.pgn4.length > LIMITS.pgn4Bytes) fail('pgn4 is too long');
  // Structural check only: tags present and the mode agrees. Replaying the movetext here
  // would prove legality but costs ~20 ms of CPU per 100 plies, past the Workers free-plan
  // budget of 10 ms per request. Local games are client-reported anyway (legality would not
  // prove they were really played), and anything recomputed from history replays it then.
  const tags = new Map([...v.pgn4.matchAll(/\[(\w+)\s+"([^"]*)"\]/g)].map((m) => [m[1], m[2]]));
  if (!tags.has('Pgn4Version')) fail('pgn4 has no Pgn4Version tag');
  if (tags.get('Mode') !== v.mode) fail('pgn4 Mode tag does not match the record');

  if (!isObj(v.points)) fail('points must be an object');
  const points = {} as Record<Army, number>;
  for (const a of ARMIES) points[a] = finite(v.points[a], `points.${a}`);

  if (!Array.isArray(v.winners) || !v.winners.every(isArmy)) fail('winners must be armies');
  const endReason = shortStr(v.endReason, 'endReason', 64);
  const startedAtMs = finite(v.startedAtMs, 'startedAtMs');
  const endedAtMs = finite(v.endedAtMs, 'endedAtMs');

  return {
    id: v.id, mode: v.mode, seats, pgn4: v.pgn4, points, winners: [...v.winners], endReason,
    startedAtMs, endedAtMs,
  };
}

/** Settings are coerced field by field, the same forgiving way the client loads them. */
export function parseSettings(v: unknown): UserSettings {
  if (!isObj(v)) fail('settings must be an object');
  return normalizeSettings(v);
}

export function parseName(v: unknown): string {
  if (typeof v !== 'string') fail('name must be a string');
  const name = v.trim().slice(0, LIMITS.name);
  if (name.length === 0) fail('name must not be empty');
  return name;
}

