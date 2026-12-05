/**
 * Account panel: sign in, create an account, sign out. The panel stays hidden unless the
 * deployment has accounts set up (`/api/health` says so), so the static site without its API
 * looks and plays exactly as before.
 *
 * All the account logic lives in @4wc/store's accountSession (and is tested there against the
 * real API); this file only binds it to the page.
 */

import { AccountError, accountErrorMessage, accountSession, accountsClient } from '@4wc/store';
import type { AccountSession, AccountState, Persistence, SyncResult } from '@4wc/store';

export interface AccountPanelHooks {
  /** The player's name to use for a new account (the "You" name field). */
  currentName(): string;
  /** Local history, settings or the profile name may have changed after a sync. */
  onSynced(result: SyncResult): void;
  /** The signed-in state changed (for the guest note). */
  onState(state: AccountState): void;
}

export function mountAccountPanel(persistence: Persistence, hooks: AccountPanelHooks): AccountSession {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const panel = $('account');
  const form = $<HTMLFormElement>('authForm');
  const email = $<HTMLInputElement>('authEmail');
  const password = $<HTMLInputElement>('authPassword');
  const signInBtn = $<HTMLButtonElement>('signIn');
  const signUpBtn = $<HTMLButtonElement>('signUp');
  const signedIn = $('accountIn');
  const who = $('accountWho');
  const signOutBtn = $<HTMLButtonElement>('signOut');
  const msg = $('accountMsg');

  const say = (text: string): void => {
    msg.textContent = text;
  };

  const render = (state: AccountState): void => {
    panel.hidden = state.kind === 'unavailable';
    form.hidden = state.kind !== 'signedOut';
    signedIn.hidden = state.kind !== 'signedIn';
    if (state.kind === 'signedIn') who.textContent = state.account.email;
    hooks.onState(state);
  };

  const session = accountSession(
    persistence,
    accountsClient((input, init) => fetch(input, init)),
    {
      onState: render,
      onSynced: (r) => {
        say(r.guestClaimedElsewhere
          ? "This device's earlier games belong to another account, so they stay on this device."
          : r.uploaded + r.downloaded > 0
            ? `Synced: ${r.uploaded} sent, ${r.downloaded} received.`
            : 'Your games are saved to your account.');
        hooks.onSynced(r);
      },
      onError: say,
    },
  );

  const busy = (on: boolean): void => {
    for (const b of [signInBtn, signUpBtn, signOutBtn]) b.disabled = on;
  };

  const attempt = async (what: 'in' | 'up'): Promise<void> => {
    if (!form.reportValidity()) return;
    busy(true);
    say(what === 'in' ? 'Signing in…' : 'Creating your account…');
    try {
      if (what === 'in') await session.signIn(email.value.trim(), password.value);
      else await session.signUp(email.value.trim(), password.value, hooks.currentName());
      password.value = '';
    } catch (e) {
      say(e instanceof AccountError && e.status === 401 && what === 'in'
        ? "That email and password don't match."
        : accountErrorMessage(e));
    } finally {
      busy(false);
    }
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void attempt('in');
  });
  signUpBtn.addEventListener('click', () => {
    password.autocomplete = 'new-password';
    void attempt('up');
  });
  signOutBtn.addEventListener('click', () => {
    busy(true);
    void session.signOut()
      .then(() => say('Signed out. Your games stay on this device.'))
      .catch((e: unknown) => say(accountErrorMessage(e)))
      .finally(() => busy(false));
  });

  // Coming back to the tab is a good moment to pick up games played on another device.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && session.state.kind === 'signedIn') void session.sync();
  });

  void session.boot();
  return session;
}
