/**
 * Accounts client: talks to the accounts API (apps/api, served at /api on the same site).
 *
 * The local adapter stays the source the app reads from, so play never waits on the network
 * and works offline. Signing in CLAIMS the guest profile: its games and settings are copied
 * into the account rather than replaced (ports.ts), and `syncAccount` then keeps both sides in
 * step — local games the account lacks go up, account games this device lacks come down. Every
 * step is idempotent, so a sync interrupted by a dropped connection is finished by the next.
 *
 * The HTTP port is an injected fetch, so tests run this against the real API handler in-process
 * and the browser passes its own fetch (cookies ride along because the API is same-origin).
 */

import type { UserSettings } from '@4wc/ui-core';
import type { GameRecord, GameSummary, Persistence } from './ports.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Account {
  id: string;
  name: string;
  email: string;
  /** Guest ids this account has claimed — one per device it was used on before signing in. */
  guestIds: string[];
}

/** An API call that failed. `status` 0 means the network itself failed. */
export class AccountError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'AccountError';
    this.status = status;
  }
}

/**
 * Games per claim request. The API runs on Cloudflare Workers, whose free plan allows 10 ms of
 * CPU per request, so a long guest history goes up in small batches rather than one large body.
 */
export const CLAIM_BATCH = 10;

export interface ClaimResult {
  guestId: string;
  stored: number;
  skipped: number;
}

/** What this deployment offers. Both false when the API is absent or unconfigured. */
export interface AccountFeatures {
  accounts: boolean;
  /** Reset links can be emailed (the deployment has an email sender configured). */
  passwordReset: boolean;
}

export interface AccountsClient {
  features(): Promise<AccountFeatures>;
  /** Whether this deployment has accounts set up. False when the API is absent or unconfigured. */
  available(): Promise<boolean>;
  signUp(input: { email: string; password: string; name: string }): Promise<Account>;
  signIn(input: { email: string; password: string }): Promise<Account>;
  signOut(): Promise<void>;
  /**
   * Email a reset link to this address if it has an account. Answers the same either way, so
   * the reply never says whether an address is registered.
   */
  requestPasswordReset(email: string): Promise<void>;
  /** Set a new password with the token from a reset link. Signs the account out everywhere. */
  resetPassword(token: string, newPassword: string): Promise<void>;
  /** The signed-in account, or null. */
  me(): Promise<Account | null>;
  rename(name: string): Promise<Account>;
  loadSettings(): Promise<UserSettings | null>;
  saveSettings(settings: UserSettings): Promise<void>;
  listGames(limit?: number): Promise<{ games: GameSummary[]; count: number }>;
  getGame(id: string): Promise<GameRecord | null>;
  saveGame(record: GameRecord): Promise<void>;
  claim(input: { guestId: string; games: GameRecord[]; settings: UserSettings | null }): Promise<ClaimResult>;
}

export const RESET_LINK_EXPIRED = 'This reset link has expired or was already used. Ask for a new one.';

export function accountsClient(fetchFn: FetchLike, base = ''): AccountsClient {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetchFn(base + path, {
        ...init,
        credentials: 'same-origin',
        headers: {
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    } catch (e) {
      throw new AccountError(0, e instanceof Error ? e.message : 'network error');
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text === '' ? null : JSON.parse(text);
    } catch {
      /* non-JSON (for example a static 404 page when the API is not deployed) */
    }
    if (!res.ok) {
      const d = data as { error?: unknown; message?: unknown } | null;
      const msg = typeof d?.message === 'string' ? d.message
        : typeof d?.error === 'string' ? d.error : `HTTP ${res.status}`;
      throw new AccountError(res.status, msg);
    }
    return data as T;
  }

  const send = (method: string, body?: unknown): RequestInit =>
    ({ method, body: body === undefined ? undefined : JSON.stringify(body) });

  const client: AccountsClient = {
    async features() {
      try {
        const h = await call<{ accounts?: unknown; passwordReset?: unknown }>('/api/health');
        const accounts = h?.accounts === true;
        return { accounts, passwordReset: accounts && h?.passwordReset === true };
      } catch {
        return { accounts: false, passwordReset: false };
      }
    },
    async available() {
      return (await client.features()).accounts;
    },
    async signUp({ email, password, name }) {
      await call('/api/auth/sign-up/email', send('POST', { email, password, name }));
      const a = await client.me();
      if (a === null) throw new AccountError(401, 'signed up but no session was started');
      return a;
    },
    async signIn({ email, password }) {
      await call('/api/auth/sign-in/email', send('POST', { email, password }));
      const a = await client.me();
      if (a === null) throw new AccountError(401, 'signed in but no session was started');
      return a;
    },
    async signOut() {
      await call('/api/auth/sign-out', send('POST', {}));
    },
    async requestPasswordReset(email) {
      await call('/api/auth/request-password-reset', send('POST', { email }));
    },
    async resetPassword(token, newPassword) {
      try {
        await call('/api/auth/reset-password', send('POST', { token, newPassword }));
      } catch (e) {
        if (e instanceof AccountError && e.status === 400 && /invalid token/i.test(e.message)) {
          throw new AccountError(400, RESET_LINK_EXPIRED);
        }
        throw e;
      }
    },
    async me() {
      try {
        const r = await call<{ user: Omit<Account, 'guestIds'>; guestIds: string[] }>('/api/me');
        return { ...r.user, guestIds: r.guestIds };
      } catch (e) {
        if (e instanceof AccountError && (e.status === 401 || e.status === 503)) return null;
        throw e;
      }
    },
    async rename(name) {
      const r = await call<{ user: Omit<Account, 'guestIds'>; guestIds: string[] }>(
        '/api/me', send('PATCH', { name }),
      );
      return { ...r.user, guestIds: r.guestIds };
    },
    async loadSettings() {
      return (await call<{ settings: UserSettings | null }>('/api/settings')).settings;
    },
    async saveSettings(settings) {
      await call('/api/settings', send('PUT', settings));
    },
    async listGames(limit = 50) {
      return call<{ games: GameSummary[]; count: number }>(`/api/games?limit=${limit}`);
    },
    async getGame(id) {
      try {
        return (await call<{ game: GameRecord }>(`/api/games/${encodeURIComponent(id)}`)).game;
      } catch (e) {
        if (e instanceof AccountError && e.status === 404) return null;
        throw e;
      }
    },
    async saveGame(record) {
      await call(`/api/games/${encodeURIComponent(record.id)}`, send('PUT', record));
    },
    async claim(input) {
      return call<ClaimResult>('/api/claim', send('POST', input));
    },
  };
  return client;
}

export interface SyncResult {
  account: Account;
  /** Local games sent up to the account. */
  uploaded: number;
  /** Account games copied down to this device. */
  downloaded: number;
  /** The settings now in effect: the account's if it had some, otherwise this device's. */
  settings: UserSettings | null;
  /**
   * True when this device's guest profile already belongs to a different account. Its games
   * then stay on this device only (they are someone else's history), and the signed-in
   * account's games still come down.
   */
  guestClaimedElsewhere: boolean;
}

/**
 * Bring this device and the signed-in account into step.
 *
 * 1. Claim this device's guest id and send up the local games the account does not have yet,
 *    in batches. The first batch carries the local settings, which the server keeps only if
 *    the account has none. If another account already claimed this guest, nothing goes up.
 * 2. Copy down the account's games this device does not have (up to `limit`, newest first).
 * 3. Adopt the account's settings locally.
 */
export async function syncAccount(
  local: Persistence, client: AccountsClient, opts: { limit?: number } = {},
): Promise<SyncResult> {
  const limit = opts.limit ?? 200;
  const account = await client.me();
  if (account === null) throw new AccountError(401, 'not signed in');

  const profile = await local.profiles.ensureGuest();
  const remote = await client.listGames(limit);
  const remoteIds = new Set(remote.games.map((g) => g.id));

  const localSummaries = await local.games.list(limit);
  const missingUp: GameRecord[] = [];
  for (const s of localSummaries) {
    if (remoteIds.has(s.id)) continue;
    const rec = await local.games.get(s.id);
    if (rec !== null) missingUp.push(rec);
  }

  const localSettings = await local.settings.load();
  let uploaded = 0;
  let guestClaimedElsewhere = false;
  let first = true;
  // Always claim at least once, even with nothing to upload, so the guest id is recorded.
  for (let i = 0; i < missingUp.length || first; i += CLAIM_BATCH) {
    try {
      const r = await client.claim({
        guestId: profile.id,
        games: missingUp.slice(i, i + CLAIM_BATCH),
        settings: first ? localSettings : null,
      });
      uploaded += r.stored;
    } catch (e) {
      if (!(e instanceof AccountError && e.status === 409)) throw e;
      guestClaimedElsewhere = true;
      break;
    }
    first = false;
  }

  const localIds = new Set(localSummaries.map((s) => s.id));
  let downloaded = 0;
  // Oldest first, so the local newest-first index ends up in the same order as the account's.
  for (const s of [...remote.games].reverse()) {
    if (localIds.has(s.id)) continue;
    const rec = await client.getGame(s.id);
    if (rec === null) continue;
    await local.games.save(rec);
    downloaded += 1;
  }

  const settings = await client.loadSettings();
  if (settings !== null) await local.settings.save(settings);

  return {
    account: await client.me() ?? account,
    uploaded,
    downloaded,
    settings: settings ?? localSettings,
    guestClaimedElsewhere,
  };
}

export type AccountState =
  | { kind: 'unavailable' }
  | { kind: 'signedOut' }
  | { kind: 'signedIn'; account: Account };

export interface AccountSessionHooks {
  /** The account state changed (shown in the UI). */
  onState?(state: AccountState): void;
  /** A sync finished: local history, settings or the profile name may have changed. */
  onSynced?(result: SyncResult): void;
  /** A background step failed; the message is ready to show to the player. */
  onError?(message: string): void;
}

export interface AccountSession {
  readonly state: AccountState;
  /** Whether "Forgot password?" can be offered (known after boot). */
  readonly canResetPassword: boolean;
  /** Find out whether accounts are set up and whether this browser is signed in; sync if so. */
  boot(): Promise<void>;
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, password: string, name: string): Promise<void>;
  signOut(): Promise<void>;
  requestPasswordReset(email: string): Promise<void>;
  /** Set a new password from a reset link. Every session ends, so this browser is signed out too. */
  resetPassword(token: string, newPassword: string): Promise<void>;
  /** Sync now (single-flight: a sync already running is joined, not repeated). */
  sync(): Promise<SyncResult | null>;
  /** Mirror a finished game. A failure is harmless: the next sync sends it. */
  gameFinished(record: GameRecord): Promise<void>;
  settingsChanged(settings: UserSettings): Promise<void>;
  renamed(name: string): Promise<void>;
}

/** A message for the player, from any error an account call can raise. */
export function accountErrorMessage(e: unknown): string {
  if (e instanceof AccountError) {
    if (e.status === 0) return "Couldn't reach the server. Check your connection and try again.";
    if (e.status === 429) return 'Too many tries. Wait a minute, then try again.';
    if (e.status === 503) return "Accounts aren't available right now.";
    return e.message;
  }
  return e instanceof Error ? e.message : 'Something went wrong.';
}

/**
 * The account lifecycle the app drives: boot, sign in or up, sync, mirror new games and
 * settings, sign out. Signing out leaves this device's games where they are. Methods that the
 * player triggers (sign in, sign up, sign out) throw an AccountError for the UI to show;
 * background work reports through `onError` instead and never throws.
 */
export function accountSession(
  local: Persistence, client: AccountsClient, hooks: AccountSessionHooks = {},
): AccountSession {
  let state: AccountState = { kind: 'unavailable' };
  let canResetPassword = false;
  let running: Promise<SyncResult | null> | null = null;

  const setState = (next: AccountState): void => {
    state = next;
    hooks.onState?.(next);
  };
  const report = (e: unknown): void => hooks.onError?.(accountErrorMessage(e));

  /** The account's name is the player's name on every device. */
  async function adoptName(account: Account): Promise<void> {
    const profile = await local.profiles.ensureGuest();
    if (profile.name !== account.name) await local.profiles.rename(account.name);
  }

  const session: AccountSession = {
    get state() {
      return state;
    },
    get canResetPassword() {
      return canResetPassword;
    },
    async boot() {
      const features = await client.features();
      canResetPassword = features.passwordReset;
      if (!features.accounts) {
        setState({ kind: 'unavailable' });
        return;
      }
      let account: Account | null = null;
      try {
        account = await client.me();
      } catch (e) {
        report(e);
      }
      if (account === null) {
        setState({ kind: 'signedOut' });
        return;
      }
      setState({ kind: 'signedIn', account });
      await session.sync();
    },
    async signIn(email, password) {
      const account = await client.signIn({ email, password });
      setState({ kind: 'signedIn', account });
      await session.sync();
    },
    async signUp(email, password, name) {
      const account = await client.signUp({ email, password, name });
      setState({ kind: 'signedIn', account });
      await session.sync();
    },
    async signOut() {
      await client.signOut();
      setState({ kind: 'signedOut' });
    },
    async requestPasswordReset(email) {
      await client.requestPasswordReset(email);
    },
    async resetPassword(token, newPassword) {
      await client.resetPassword(token, newPassword);
      if (state.kind === 'signedIn') setState({ kind: 'signedOut' });
    },
    sync() {
      if (running !== null) return running;
      running = (async () => {
        try {
          if (state.kind !== 'signedIn') return null;
          const result = await syncAccount(local, client);
          await adoptName(result.account);
          setState({ kind: 'signedIn', account: result.account });
          hooks.onSynced?.(result);
          return result;
        } catch (e) {
          if (e instanceof AccountError && e.status === 401) setState({ kind: 'signedOut' });
          report(e);
          return null;
        } finally {
          running = null;
        }
      })();
      return running;
    },
    async gameFinished(record) {
      if (state.kind !== 'signedIn') return;
      try {
        await client.saveGame(record);
      } catch {
        /* the next sync sends it */
      }
    },
    async settingsChanged(settings) {
      if (state.kind !== 'signedIn') return;
      try {
        await client.saveSettings(settings);
      } catch {
        /* the next sync keeps the account's copy; this change stays on this device */
      }
    },
    async renamed(name) {
      if (state.kind !== 'signedIn') return;
      try {
        setState({ kind: 'signedIn', account: await client.rename(name) });
      } catch (e) {
        report(e);
      }
    },
  };
  return session;
}
