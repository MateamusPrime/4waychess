import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { handle } from '../src/handler.ts';
import { ORIGIN, RESET_ENV, device, jsonInit, mailbox, record, server } from './harness.ts';
import { MIGRATIONS_DIR, sqliteD1, sqliteD1Like } from './sqlite-d1.ts';
import type { TestFetch } from './harness.ts';

async function signUp(f: TestFetch, email = 'matt@example.com', name = 'Corner King'): Promise<Response> {
  return f('/api/auth/sign-up/email', jsonInit('POST', { email, password: 'a-long-password', name }));
}

const read = async (r: Response): Promise<any> => r.json(); // eslint-disable-line @typescript-eslint/no-explicit-any

describe('configuration', () => {
  test('health reports whether accounts are set up', async () => {
    const off = await handle(new Request(`${ORIGIN}/api/health`), {});
    assert.deepEqual(await off.json(), { ok: true, accounts: false, passwordReset: false });
    const { env } = server();
    const on = await handle(new Request(`${ORIGIN}/api/health`), env);
    assert.deepEqual(await on.json(), { ok: true, accounts: true, passwordReset: false });
  });

  test('without a database every other route is 503, never a crash', async () => {
    for (const env of [{}, { BETTER_AUTH_SECRET: 'x'.repeat(40) }]) {
      const r = await handle(new Request(`${ORIGIN}/api/me`), env);
      assert.equal(r.status, 503);
      const a = await handle(new Request(`${ORIGIN}/api/auth/get-session`), env);
      assert.equal(a.status, 503);
    }
  });

  test('a fresh, empty database sets itself up on first use, with no secret configured', async () => {
    const d1 = sqliteD1();
    const env = { DB: d1 };
    const f = device(env);
    assert.equal((await signUp(f)).status, 200);
    assert.equal((await f('/api/me')).status, 200);
    // Recorded the way wrangler records migrations, so `wrangler d1 migrations apply` agrees.
    const names = d1.sqlite.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r) => r.name);
    assert.deepEqual(names, readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort());
    // Same tables and columns as applying the migration files directly.
    const shape = (db: DatabaseSync) => db.prepare(
      "SELECT m.name AS t, p.name AS c, p.type AS ty FROM sqlite_master m JOIN pragma_table_info(m.name) p "
      + "WHERE m.type = 'table' AND m.name NOT IN ('d1_migrations', 'sqlite_sequence') ORDER BY t, c").all();
    assert.deepEqual(shape(d1.sqlite), shape(server().d1.sqlite));
    // The generated secret is stable: a new isolate (no cache) still accepts the old session.
    const secret = d1.sqlite.prepare("SELECT value FROM app_secret").all();
    assert.equal(secret.length, 1);
    assert.match(String(secret[0]!.value), /^[0-9a-f]{64}$/);
    const fresh = { DB: sqliteD1Like(d1) };
    const again = await handle(new Request(`${ORIGIN}/api/me`, {
      headers: { cookie: [...f.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    }), fresh);
    assert.equal(again.status, 200);
  });

  test('a configured BETTER_AUTH_SECRET is used instead of the stored one', async () => {
    const { d1, env } = server();
    assert.equal((await signUp(device(env))).status, 200);
    assert.equal(d1.sqlite.prepare('SELECT count(*) AS n FROM app_secret').get()!.n, 0);
  });

  test('two first requests at once on a fresh database both succeed', async () => {
    const d1 = sqliteD1();
    const [a, b] = await Promise.all([
      handle(new Request(`${ORIGIN}/api/me`), { DB: d1 }),
      handle(new Request(`${ORIGIN}/api/me`), { DB: sqliteD1Like(d1) }),
    ]);
    assert.deepEqual([a.status, b.status], [401, 401]);
  });
});

describe('sign-up, sign-in, sign-out', () => {
  test('signing up starts a session; /api/me reports the account', async () => {
    const { env } = server();
    const f = device(env);
    assert.equal((await f('/api/me')).status, 401);
    const r = await signUp(f);
    assert.equal(r.status, 200, await r.clone().text());
    const me = await read(await f('/api/me'));
    assert.equal(me.user.email, 'matt@example.com');
    assert.equal(me.user.name, 'Corner King');
    assert.deepEqual(me.guestIds, []);
  });

  test('the password is stored as a PBKDF2 hash, never in the clear', async () => {
    const { env, d1 } = server();
    await signUp(device(env));
    const row = d1.sqlite.prepare('select "password" from "account"').get() as { password: string };
    assert.match(row.password, /^pbkdf2-sha256\$/);
    assert.ok(!row.password.includes('a-long-password'));
  });

  test('sign-in needs the right password; sign-out ends the session', async () => {
    const { env } = server();
    await signUp(device(env));

    const wrong = device(env);
    const bad = await wrong('/api/auth/sign-in/email', jsonInit('POST', { email: 'matt@example.com', password: 'not-the-password' }));
    assert.equal(bad.status, 401);
    assert.equal((await wrong('/api/me')).status, 401);

    const other = device(env);
    const ok = await other('/api/auth/sign-in/email', jsonInit('POST', { email: 'MATT@example.com', password: 'a-long-password' }));
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await other('/api/me')).status, 200);

    const out = await other('/api/auth/sign-out', jsonInit('POST', {}));
    assert.equal(out.status, 200);
    assert.equal((await other('/api/me')).status, 401);
  });

  test('a second account with the same email is refused', async () => {
    const { env } = server();
    await signUp(device(env));
    const again = await signUp(device(env));
    assert.notEqual(again.status, 200);
  });

  test('short passwords are refused', async () => {
    const { env } = server();
    const r = await device(env)('/api/auth/sign-up/email', jsonInit('POST', { email: 'a@b.co', password: 'short', name: 'A' }));
    assert.equal(r.status, 400);
  });

  test('auth writes from another site are refused', async () => {
    const { env } = server();
    const evil = device(env, { origin: 'https://evil.example' });
    const r = await signUp(evil);
    assert.equal(r.status, 403);
  });
});

describe('profile and settings', () => {
  test('rename changes the display name, trimmed and capped', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const r = await read(await f('/api/me', jsonInit('PATCH', { name: `  ${'Q'.repeat(60)}  ` })));
    assert.equal(r.user.name, 'Q'.repeat(40));
    assert.equal((await f('/api/me', jsonInit('PATCH', { name: '   ' }))).status, 400);
  });

  test('settings start empty, round-trip, and are coerced to valid values', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    assert.deepEqual(await read(await f('/api/settings')), { settings: null });
    const put = await f('/api/settings', jsonInit('PUT', { themeId: 'nope', sound: false, extra: 1 }));
    assert.equal(put.status, 200);
    const got = (await read(await f('/api/settings'))).settings;
    assert.equal(got.sound, false);
    assert.equal(got.themeId, 'midnight');
    assert.equal('extra' in got, false);
  });

  test('our own API refuses cross-site writes too', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const r = await f('/api/settings', { ...jsonInit('PUT', { sound: false }), headers: { 'content-type': 'application/json', origin: 'https://evil.example' } });
    // The harness sets Origin for writes; override it by calling handle directly.
    const direct = await handle(new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT', body: '{}', headers: { origin: 'https://evil.example', cookie: [...f.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    }), env);
    assert.equal(r.status, 200); // same-origin via the harness
    assert.equal(direct.status, 403);
  });
});

describe('games', () => {
  test('a stored game lists and reads back exactly', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const g = record('g1', { seed: 11, plies: 60 });
    const put = await f('/api/games/g1', jsonInit('PUT', g));
    assert.equal(put.status, 201, await put.clone().text());
    const again = await f('/api/games/g1', jsonInit('PUT', g));
    assert.equal(again.status, 200, 'storing the same game twice is a no-op');

    const list = await read(await f('/api/games'));
    assert.equal(list.count, 1);
    assert.equal(list.games[0].id, 'g1');
    assert.equal('pgn4' in list.games[0], false, 'summaries do not carry the movetext');

    const one = await read(await f('/api/games/g1'));
    assert.deepEqual(one.game, g);
    assert.equal((await f('/api/games/missing')).status, 404);
  });

  test('a record whose PGN4 is not PGN4, or disagrees on the mode, is refused', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const g = record('bad', { seed: 3 });
    for (const pgn4 of ['1. e2-e4 *', g.pgn4.replace('[Mode "ffa"]', '[Mode "teams"]'), '', 'x'.repeat(300_000)]) {
      const r = await f('/api/games/bad', jsonInit('PUT', { ...g, pgn4 }));
      assert.equal(r.status, 400, pgn4.slice(0, 40));
    }
  });

  test('records with the wrong shape are refused with a reason', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const g = record('x1');
    const cases: [string, unknown][] = [
      ['id mismatch', { ...g, id: 'x2' }],
      ['bad mode', { ...g, mode: 'chaos' }],
      ['three seats', { ...g, seats: g.seats.slice(0, 3) }],
      ['bad status', { ...g, seats: g.seats.map((s, i) => (i === 0 ? { ...s, status: 'asleep' } : s)) }],
      ['points not numbers', { ...g, points: { ...g.points, red: 'lots' } }],
      ['not json', null],
    ];
    for (const [label, body] of cases) {
      const init = body === null
        ? { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{nope' }
        : jsonInit('PUT', body);
      const r = await f('/api/games/x1', init);
      assert.equal(r.status, 400, label);
    }
    assert.equal((await f('/api/games/bad%20id', jsonInit('PUT', g))).status, 400);
  });

  test("one account never sees another's games", async () => {
    const { env } = server();
    const a = device(env);
    const b = device(env);
    await signUp(a, 'a@example.com');
    await signUp(b, 'b@example.com');
    await a('/api/games/shared-id', jsonInit('PUT', record('shared-id', { seed: 1 })));
    assert.equal((await read(await b('/api/games'))).count, 0);
    assert.equal((await b('/api/games/shared-id')).status, 404);
    // The same game id can exist independently in each account.
    assert.equal((await b('/api/games/shared-id', jsonInit('PUT', record('shared-id', { seed: 2 })))).status, 201);
  });

  test('signed-out requests are 401', async () => {
    const { env } = server();
    const f = device(env);
    assert.equal((await f('/api/games')).status, 401);
    assert.equal((await f('/api/games/g', jsonInit('PUT', record('g')))).status, 401);
  });
});

describe('claiming a guest history', () => {
  test('claim stores the games once, records the guest id, and is safe to retry', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const games = [record('c1', { seed: 1 }), record('c2', { seed: 2 }), record('c3', { seed: 3 })];
    const first = await read(await f('/api/claim', jsonInit('POST', { guestId: 'guest-dev1', games, settings: { sound: false } })));
    assert.deepEqual(first, { guestId: 'guest-dev1', stored: 3, skipped: 0 });
    const retry = await read(await f('/api/claim', jsonInit('POST', { guestId: 'guest-dev1', games, settings: null })));
    assert.deepEqual(retry, { guestId: 'guest-dev1', stored: 0, skipped: 3 });

    const me = await read(await f('/api/me'));
    assert.deepEqual(me.guestIds, ['guest-dev1']);
    assert.equal((await read(await f('/api/games'))).count, 3);
    assert.equal((await read(await f('/api/settings'))).settings.sound, false);
  });

  test("the guest's settings never overwrite settings the account already has", async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    await f('/api/settings', jsonInit('PUT', { sound: false, showCoords: false }));
    await f('/api/claim', jsonInit('POST', { guestId: 'guest-dev2', games: [], settings: { sound: true, showCoords: true } }));
    const s = (await read(await f('/api/settings'))).settings;
    assert.equal(s.sound, false);
    assert.equal(s.showCoords, false);
  });

  test('a guest id belongs to one account', async () => {
    const { env } = server();
    const a = device(env);
    const b = device(env);
    await signUp(a, 'a@example.com');
    await signUp(b, 'b@example.com');
    assert.equal((await a('/api/claim', jsonInit('POST', { guestId: 'guest-shared', games: [] }))).status, 200);
    assert.equal((await b('/api/claim', jsonInit('POST', { guestId: 'guest-shared', games: [] }))).status, 409);
  });

  test('one bad game rejects the whole claim and stores nothing', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const good = record('ok1', { seed: 5 });
    const bad = { ...record('bad1', { seed: 6 }), pgn4: '[Mode "ffa"]\n\n1. q1-q99 *' };
    const r = await f('/api/claim', jsonInit('POST', { guestId: 'guest-dev3', games: [good, bad] }));
    assert.equal(r.status, 400);
    assert.match((await read(r)).error, /^games\[1\]/);
    assert.equal((await read(await f('/api/games'))).count, 0);
    assert.deepEqual((await read(await f('/api/me'))).guestIds, []);
  });

  test('claims are capped and guest ids are checked', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    const many = Array.from({ length: 201 }, () => ({}));
    assert.equal((await f('/api/claim', jsonInit('POST', { guestId: 'guest-x', games: many }))).status, 400);
    assert.equal((await f('/api/claim', jsonInit('POST', { guestId: 'not-a-guest', games: [] }))).status, 400);
  });

  test('deleting an account removes its games, settings and claims (cascade)', async () => {
    const { env, d1 } = server();
    const f = device(env);
    await signUp(f);
    await f('/api/claim', jsonInit('POST', { guestId: 'guest-gone', games: [record('d1')], settings: {} }));
    d1.sqlite.exec('delete from "user"');
    for (const t of ['game', 'user_settings', 'claimed_guest', 'session', 'account']) {
      const n = (d1.sqlite.prepare(`select count(*) as n from "${t}"`).get() as { n: number }).n;
      assert.equal(n, 0, t);
    }
  });
});

describe('routing', () => {
  test('unknown routes are 404, wrong methods 405', async () => {
    const { env } = server();
    const f = device(env);
    await signUp(f);
    assert.equal((await f('/api/nope')).status, 404);
    assert.equal((await f('/api/games', jsonInit('DELETE', {}))).status, 405);
    assert.equal((await f('/api/claim')).status, 405);
  });
});

describe('rate limiting', () => {
  test('repeated sign-in attempts from one address are throttled (counted in D1)', async () => {
    const { env, d1 } = server();
    await signUp(device(env));
    const attacker = device(env);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await attacker('/api/auth/sign-in/email', {
        ...jsonInit('POST', { email: 'matt@example.com', password: `guess-number-${i}` }),
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
      });
      statuses.push(r.status);
    }
    assert.ok(statuses.includes(429), `expected a 429 among ${statuses.join(',')}`);
    const n = (d1.sqlite.prepare('select count(*) as n from "rateLimit"').get() as { n: number }).n;
    assert.ok(n > 0, 'the counter lives in the database, shared by every isolate');
  });
});

describe('password reset', () => {
  const request = (f: TestFetch, email: string, ip = '198.51.100.1') => f('/api/auth/request-password-reset', {
    ...jsonInit('POST', { email }),
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
  });
  const reset = (f: TestFetch, token: string, newPassword: string) =>
    f('/api/auth/reset-password', jsonInit('POST', { token, newPassword }));
  const signIn = (f: TestFetch, password: string) =>
    f('/api/auth/sign-in/email', jsonInit('POST', { email: 'matt@example.com', password }));
  const health = async (env: Parameters<typeof handle>[1]) =>
    read(await handle(new Request(`${ORIGIN}/api/health`), env));

  test('stays off until both email secrets are set, and says so in /api/health', async () => {
    for (const extra of [{}, { RESEND_API_KEY: 'k' }, { EMAIL_FROM: 'a@example.com' }, { RESEND_API_KEY: ' ', EMAIL_FROM: 'a@example.com' }]) {
      const { env } = server(extra);
      assert.equal((await health(env)).passwordReset, false, JSON.stringify(extra));
      const mail = mailbox();
      try {
        const f = device(env);
        await signUp(f);
        const r = await request(f, 'matt@example.com');
        assert.equal(r.status, 400);
        assert.equal((await read(r)).code, 'RESET_PASSWORD_DISABLED');
        assert.equal(mail.sent.length, 0);
      } finally {
        mail.restore();
      }
    }
    assert.equal((await health({ ...RESET_ENV })).passwordReset, false, 'no database, no reset');
    assert.equal((await health(server(RESET_ENV).env)).passwordReset, true);
  });

  test('a reset link sets a new password, works once, and signs the account out everywhere', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox();
    try {
      const phone = device(env);
      await signUp(phone);
      const laptop = device(env);
      assert.equal((await signIn(laptop, 'a-long-password')).status, 200);

      const stranger = device(env);
      const r = await request(stranger, 'matt@example.com');
      assert.equal(r.status, 200);
      assert.equal(mail.sent.length, 1);
      const sent = mail.sent[0]!;
      assert.equal(sent.authorization, 'Bearer re_test_key');
      assert.equal(sent.from, RESET_ENV.EMAIL_FROM);
      assert.deepEqual(sent.to, ['matt@example.com']);
      assert.match(sent.subject, /reset/i);
      const token = mail.lastToken();
      assert.ok(sent.text.includes(`${ORIGIN}/#reset=${token}`), 'the link opens the site itself');
      assert.ok(sent.html.includes(`${ORIGIN}/#reset=${token}`));

      assert.equal((await reset(stranger, token, 'short')).status, 400, 'the usual length rule applies');
      const ok = await reset(stranger, token, 'a-brand-new-password');
      assert.equal(ok.status, 200);
      assert.equal((await reset(stranger, token, 'yet-another-password')).status, 400, 'a link works once');

      // Every existing session ended with the old password.
      assert.equal((await phone('/api/me')).status, 401);
      assert.equal((await laptop('/api/me')).status, 401);
      const fresh = device(env);
      assert.equal((await signIn(fresh, 'a-long-password')).status, 401);
      assert.equal((await signIn(fresh, 'a-brand-new-password')).status, 200);
      assert.equal((await fresh('/api/me')).status, 200);
    } finally {
      mail.restore();
    }
  });

  test('the reply is the same whether or not the address has an account', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox();
    try {
      const f = device(env);
      await signUp(f);
      const known = await request(device(env), 'matt@example.com', '198.51.100.2');
      const unknown = await request(device(env), 'nobody@example.com', '198.51.100.3');
      assert.equal(known.status, unknown.status);
      assert.deepEqual(await read(known), await read(unknown));
      assert.equal(mail.sent.length, 1, 'only the real account gets an email');
    } finally {
      mail.restore();
    }
  });

  test('a refused email is logged, not shown, so the reply still gives nothing away', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox({ status: 500 });
    const errors: unknown[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => { errors.push(a.join(' ')); };
    try {
      await signUp(device(env));
      const r = await request(device(env), 'matt@example.com');
      assert.equal(r.status, 200);
      assert.equal(mail.sent.length, 1);
      assert.ok(errors.some((e) => /password reset email failed/.test(String(e))));
    } finally {
      console.error = realError;
      mail.restore();
    }
  });

  test('with waitUntil, the email goes out after the reply', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox();
    try {
      await signUp(device(env));
      const tasks: Promise<unknown>[] = [];
      const r = await handle(new Request(`${ORIGIN}/api/auth/request-password-reset`, {
        ...jsonInit('POST', { email: 'matt@example.com' }),
        headers: { 'content-type': 'application/json', origin: ORIGIN },
      }), env, (t) => tasks.push(t));
      assert.equal(r.status, 200);
      assert.equal(tasks.length, 1, 'the send was handed to waitUntil');
      await Promise.all(tasks);
      assert.equal(mail.sent.length, 1);
    } finally {
      mail.restore();
    }
  });

  test('reset requests are throttled per address', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox();
    try {
      await signUp(device(env));
      const f = device(env);
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await request(f, 'matt@example.com', '203.0.113.50')).status);
      assert.ok(statuses.includes(429), `expected a 429 among ${statuses.join(',')}`);
      assert.ok(mail.sent.length <= 3);
    } finally {
      mail.restore();
    }
  });
});
