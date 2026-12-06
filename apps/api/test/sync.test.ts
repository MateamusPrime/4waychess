import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readPgn4, serializeFen4 } from '@4wc/engine';
import {
  AccountError, CLAIM_BATCH, RESET_LINK_EXPIRED, accountErrorMessage, accountSession, accountsClient,
  localPersistence, memoryKV, syncAccount,
} from '@4wc/store';
import type { AccountState, SyncResult } from '@4wc/store';
import { handle } from '../src/handler.ts';
import { RESET_ENV, device, mailbox, record, server } from './harness.ts';
import type { TestFetch } from './harness.ts';

/**
 * The whole account story, end to end, through the real client (packages/store) and the real
 * API handler over a migrated D1: a guest plays on one device, signs up, and their history and
 * settings follow them to a second device, where every stored game still replays exactly.
 */

let clock = 1_000;
const localDevice = () => localPersistence(memoryKV(), { now: () => ++clock, random: () => 0.25 });
const client = (f: TestFetch) => accountsClient((input, init) => f(input, init));

describe('guest → account → second device', () => {
  test('history and settings follow the player, and every game still replays', async () => {
    const { env } = server();

    // Device A: play as a guest.
    const a = localDevice();
    const guest = await a.profiles.ensureGuest();
    const games = Array.from({ length: CLAIM_BATCH + 3 }, (_, i) =>
      record(`ga-${i}`, { seed: i + 1, plies: 30 + i, profileId: guest.id, endedAtMs: 10_000 + i }));
    for (const g of games) await a.games.save(g);
    await a.settings.save({ themeId: 'midnight', colorblind: true, showCoords: false, rotateOnHandoff: true, sound: false, reducedMotion: false });

    // Sign up on device A and sync: everything goes up, in more than one batch.
    const ca = client(device(env));
    const account = await ca.signUp({ email: 'matt@example.com', password: 'a-long-password', name: guest.name });
    assert.equal(account.name, guest.name);
    const up = await syncAccount(a, ca);
    assert.equal(up.uploaded, games.length);
    assert.equal(up.downloaded, 0);
    assert.deepEqual(up.account.guestIds, [guest.id]);
    assert.equal(up.settings?.colorblind, true);

    // A second sync has nothing to do.
    const again = await syncAccount(a, ca);
    assert.equal(again.uploaded, 0);
    assert.equal(again.downloaded, 0);

    // Device B: a fresh browser, its own guest, one game of its own. Sign in and sync.
    const b = localDevice();
    const guestB = await b.profiles.ensureGuest();
    await b.games.save(record('gb-0', { seed: 99, profileId: guestB.id, endedAtMs: 20_000 }));
    const cb = client(device(env));
    await cb.signIn({ email: 'matt@example.com', password: 'a-long-password' });
    const down = await syncAccount(b, cb);
    assert.equal(down.uploaded, 1, "device B's own game goes up");
    assert.equal(down.downloaded, games.length, "device A's games come down");
    assert.deepEqual(new Set(down.account.guestIds), new Set([guest.id, guestB.id]));
    // B adopts the account's settings rather than its own defaults.
    assert.equal((await b.settings.load())?.colorblind, true);

    // Every game on B replays to the same final position as the original.
    assert.equal(await b.games.count(), games.length + 1);
    for (const g of games) {
      const got = await b.games.get(g.id);
      assert.ok(got !== null, g.id);
      assert.deepEqual(got, g);
      assert.equal(
        serializeFen4(readPgn4(got.pgn4).game.pos), serializeFen4(readPgn4(g.pgn4).game.pos), g.id,
      );
    }

    // And A picks up B's game on its next sync.
    const back = await syncAccount(a, ca);
    assert.equal(back.downloaded, 1);
    assert.ok((await a.games.get('gb-0')) !== null);
  });

  test("a guest another account already claimed keeps its games local, but the account's still come down", async () => {
    const { env } = server();
    const shared = localDevice();
    await shared.games.save(record('s-0', { seed: 4 }));

    const c1 = client(device(env));
    await c1.signUp({ email: 'one@example.com', password: 'a-long-password', name: 'One' });
    await syncAccount(shared, c1);

    const c2 = client(device(env));
    await c2.signUp({ email: 'two@example.com', password: 'a-long-password', name: 'Two' });
    await c2.saveGame(record('two-0', { seed: 5 }));
    const r = await syncAccount(shared, c2);
    assert.equal(r.guestClaimedElsewhere, true);
    assert.equal(r.uploaded, 0);
    assert.equal(r.downloaded, 1);
    assert.deepEqual((await c2.listGames()).games.map((g) => g.id), ['two-0'], "One's game did not go to Two");
    assert.equal(await shared.games.count(), 2);
  });
});

describe('account session (what the web app drives)', () => {
  const watch = () => {
    const states: AccountState['kind'][] = [];
    const synced: SyncResult[] = [];
    const errors: string[] = [];
    return {
      states, synced, errors,
      hooks: {
        onState: (s: AccountState) => states.push(s.kind),
        onSynced: (r: SyncResult) => synced.push(r),
        onError: (m: string) => errors.push(m),
      },
    };
  };

  test('is unavailable when the deployment has no accounts set up', async () => {
    const w = watch();
    const s = accountSession(localDevice(),
      accountsClient((i, init) => handle(new Request(`http://x${i}`, init), {})), w.hooks);
    await s.boot();
    assert.equal(s.state.kind, 'unavailable');
    await s.gameFinished(record('g'));
    assert.deepEqual(w.errors, []);
  });

  test('sign up, play, change settings, rename, sign out; another browser picks it all up', async () => {
    const { env } = server();
    const local = localDevice();
    const guest = await local.profiles.ensureGuest();
    await local.games.save(record('before-signup', { seed: 2, profileId: guest.id }));

    const w = watch();
    const s = accountSession(local, client(device(env)), w.hooks);
    await s.boot();
    assert.equal(s.state.kind, 'signedOut');

    await s.signUp('p@example.com', 'a-long-password', guest.name);
    assert.equal(s.state.kind, 'signedIn');
    assert.equal(w.synced.length, 1);
    assert.equal(w.synced[0]!.uploaded, 1, 'the guest history went up on sign-up');

    await s.gameFinished(record('after-signup', { seed: 3, profileId: guest.id, endedAtMs: 50_000 }));
    const theme = { themeId: 'midnight', colorblind: false, showCoords: true, rotateOnHandoff: false, sound: true, reducedMotion: true } as const;
    await s.settingsChanged(theme);
    await s.renamed('Matt');
    assert.equal(s.state.kind === 'signedIn' && s.state.account.name, 'Matt');

    await s.signOut();
    assert.equal(s.state.kind, 'signedOut');
    await s.gameFinished(record('signed-out', { seed: 6 }));

    // Another browser, already signed in (its cookie survives a reload): boot syncs.
    const otherFetch = device(env);
    await client(otherFetch).signIn({ email: 'p@example.com', password: 'a-long-password' });
    const other = localDevice();
    const w2 = watch();
    const s2 = accountSession(other, client(otherFetch), w2.hooks);
    await s2.boot();
    assert.equal(s2.state.kind, 'signedIn');
    assert.equal(w2.synced[0]!.downloaded, 2);
    assert.ok(await other.games.get('after-signup'));
    assert.equal(await other.games.get('signed-out'), null, 'a game played signed out stays local');
    assert.deepEqual(await other.settings.load(), theme);
    assert.equal((await other.profiles.ensureGuest()).name, 'Matt', "the account's name is adopted");
    assert.deepEqual(w.errors, []);
    assert.deepEqual(w2.errors, []);
  });

  test('concurrent syncs share one run', async () => {
    const { env } = server();
    const s = accountSession(localDevice(), client(device(env)));
    await s.boot();
    await s.signUp('c@example.com', 'a-long-password', 'C');
    const a = s.sync();
    const b = s.sync();
    assert.equal(a, b);
    assert.ok((await a) !== null);
  });

  test('a session that expires shows as signed out, with a message, instead of throwing', async () => {
    const { env } = server();
    const f = device(env);
    const w = watch();
    const s = accountSession(localDevice(), client(f), w.hooks);
    await s.boot();
    await s.signUp('e@example.com', 'a-long-password', 'E');
    await client(f).signOut(); // the cookie is gone behind the session's back
    assert.equal(await s.sync(), null);
    assert.equal(s.state.kind, 'signedOut');
    assert.equal(w.errors.length, 1);
  });

  test('a wrong password is an error the page can show as is', async () => {
    const { env } = server();
    const s = accountSession(localDevice(), client(device(env)));
    await s.boot();
    await s.signUp('w@example.com', 'a-long-password', 'W');
    await s.signOut();
    await assert.rejects(s.signIn('w@example.com', 'not-the-password'), (e: unknown) =>
      e instanceof AccountError && e.status === 401 && /invalid email or password/i.test(accountErrorMessage(e)));
    assert.equal(s.state.kind, 'signedOut');
    assert.match(accountErrorMessage(new AccountError(0, 'Failed to fetch')), /reach the server/);
    assert.match(accountErrorMessage(new AccountError(429, '')), /Too many tries/);
  });
});

describe('client behaviour', () => {
  test('available() is false when the API is missing or not set up, true when it is', async () => {
    const notFound = accountsClient(async () => new Response('<html>404</html>', { status: 404 }));
    assert.equal(await notFound.available(), false);
    const offline = accountsClient(async () => { throw new TypeError('Failed to fetch'); });
    assert.equal(await offline.available(), false);
    const unset = accountsClient((i, init) => handle(new Request(`http://x${i}`, init), {}));
    assert.equal(await unset.available(), false);
    const { env } = server();
    assert.equal(await client(device(env)).available(), true);
  });

  test('me() is null when signed out; errors carry the status and the server reason', async () => {
    const { env } = server();
    const c = client(device(env));
    assert.equal(await c.me(), null);
    await assert.rejects(
      c.signIn({ email: 'nobody@example.com', password: 'a-long-password' }),
      (e: unknown) => e instanceof AccountError && e.status === 401,
    );
    await c.signUp({ email: 'x@example.com', password: 'a-long-password', name: 'X' });
    await assert.rejects(c.saveGame({ ...record('r1'), pgn4: 'junk' }),
      (e: unknown) => e instanceof AccountError && e.status === 400 && /Pgn4Version/.test(e.message));
    await c.signOut();
    assert.equal(await c.me(), null);
  });

  test('a network failure is an AccountError with status 0', async () => {
    const c = accountsClient(async () => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(c.listGames(), (e: unknown) => e instanceof AccountError && e.status === 0);
  });

  test('syncAccount refuses to run signed out', async () => {
    const { env } = server();
    await assert.rejects(syncAccount(localDevice(), client(device(env))),
      (e: unknown) => e instanceof AccountError && e.status === 401);
  });
});

describe('forgotten password (what the web app drives)', () => {
  test('offered only when the deployment can send email', async () => {
    const plain = accountSession(localDevice(), client(device(server().env)));
    await plain.boot();
    assert.equal(plain.state.kind, 'signedOut');
    assert.equal(plain.canResetPassword, false);

    const withEmail = accountSession(localDevice(), client(device(server(RESET_ENV).env)));
    await withEmail.boot();
    assert.equal(withEmail.canResetPassword, true);

    const none = accountsClient(async () => new Response('<html>404</html>', { status: 404 }));
    assert.deepEqual(await none.features(), { accounts: false, passwordReset: false });
  });

  test('request a link, set a new password from it, then sign in with it', async () => {
    const { env } = server(RESET_ENV);
    const mail = mailbox();
    try {
      const states: AccountState['kind'][] = [];
      const s = accountSession(localDevice(), client(device(env)), { onState: (st) => states.push(st.kind) });
      await s.boot();
      await s.signUp('matt@example.com', 'a-long-password', 'Corner King');
      assert.equal(s.state.kind, 'signedIn');

      await s.requestPasswordReset('matt@example.com');
      await s.requestPasswordReset('someone-else@example.com'); // no error, no email
      assert.equal(mail.sent.length, 1);

      // The link opens in this same browser: the reset ends this session too.
      await s.resetPassword(mail.lastToken(), 'a-brand-new-password');
      assert.equal(s.state.kind, 'signedOut');
      await assert.rejects(s.signIn('matt@example.com', 'a-long-password'),
        (e: unknown) => e instanceof AccountError && e.status === 401);
      await s.signIn('matt@example.com', 'a-brand-new-password');
      assert.equal(s.state.kind, 'signedIn');
    } finally {
      mail.restore();
    }
  });

  test('a used or made-up link says so in words the page can show', async () => {
    const { env } = server(RESET_ENV);
    const s = accountSession(localDevice(), client(device(env)));
    await s.boot();
    await assert.rejects(s.resetPassword('not-a-real-token', 'a-brand-new-password'),
      (e: unknown) => e instanceof AccountError && accountErrorMessage(e) === RESET_LINK_EXPIRED);
  });
});
