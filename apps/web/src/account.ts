/**
 * Account panel: sign in, create an account, sign out, reset a forgotten password. The panel
 * stays hidden unless the
 * deployment has accounts set up (`/api/health` says so), so the static site without its API
 * looks and plays exactly as before. "Forgot password?" shows only when the deployment can send
 * email. A reset link opens the page at #reset=TOKEN; the token is taken out of the address bar
 * at once and the new-password form is shown.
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
  const forgotBtn = $<HTMLButtonElement>('forgot');
  const resetForm = $<HTMLFormElement>('resetForm');
  const resetPassword = $<HTMLInputElement>('resetPassword');
  const resetSave = $<HTMLButtonElement>('resetSave');
  const resetCancel = $<HTMLButtonElement>('resetCancel');

  // A reset link: keep the token in memory only, out of the address bar and history.
  let resetToken: string | null = null;
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('reset')) {
    resetToken = hash.get('reset') || null;
    history.replaceState(null, '', location.pathname + location.search);
  }

  const say = (text: string): void => {
    msg.textContent = text;
  };

  const render = (state: AccountState): void => {
    panel.hidden = state.kind === 'unavailable';
    const resetting = resetToken !== null && state.kind !== 'unavailable';
    resetForm.hidden = !resetting;
    form.hidden = resetting || state.kind !== 'signedOut';
    // Read only after boot has run, by which time `session` is assigned.
    forgotBtn.hidden = !session.canResetPassword;
    signedIn.hidden = resetting || state.kind !== 'signedIn';
    if (state.kind === 'signedIn') who.textContent = state.account.email;
    hooks.onState(state);
  };

  const session: AccountSession = accountSession(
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
    for (const b of [signInBtn, signUpBtn, signOutBtn, forgotBtn, resetSave, resetCancel]) b.disabled = on;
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

  forgotBtn.addEventListener('click', () => {
    if (!email.reportValidity()) {
      say('Enter your email above, then tap "Forgot password?" again.');
      return;
    }
    busy(true);
    say('Sending…');
    void session.requestPasswordReset(email.value.trim())
      .then(() => say("If there's an account for that email, a reset link is on its way. It works for one hour."))
      .catch((e: unknown) => say(accountErrorMessage(e)))
      .finally(() => busy(false));
  });

  resetForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (resetToken === null || !resetForm.reportValidity()) return;
    busy(true);
    say('Saving…');
    void session.resetPassword(resetToken, resetPassword.value)
      .then(() => {
        resetToken = null;
        resetPassword.value = '';
        render(session.state);
        say('Password changed. Sign in with your new password.');
        email.focus();
      })
      .catch((err: unknown) => say(accountErrorMessage(err)))
      .finally(() => busy(false));
  });
  resetCancel.addEventListener('click', () => {
    resetToken = null;
    resetPassword.value = '';
    say('');
    render(session.state);
  });

  // Coming back to the tab is a good moment to pick up games played on another device.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && session.state.kind === 'signedIn') void session.sync();
  });

  void session.boot().then(() => {
    if (resetToken !== null && session.state.kind !== 'unavailable') {
      say('');
      resetForm.scrollIntoView({ block: 'center' });
      resetPassword.focus();
    } else if (resetToken !== null) {
      resetToken = null;
    }
  });
  return session;
}
