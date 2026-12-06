/**
 * Outgoing email, used only for password reset links.
 *
 * Sent through Resend's HTTP API, because Cloudflare Pages Functions can't use the Workers
 * `send_email` binding and Cloudflare's own Email Service only reaches addresses outside the
 * account on the Workers Paid plan. Resend's free plan covers 3,000 emails a month (100 a day).
 *
 * Off unless BOTH secrets are set on the Pages project:
 *   RESEND_API_KEY  an API key with sending access
 *   EMAIL_FROM      the sender, on a domain verified in Resend, e.g. "4-Way Chess <noreply@example.com>"
 * With either missing, `emailSender` returns null, password reset stays off, and /api/health
 * reports `passwordReset: false` so the page doesn't offer it.
 */

export interface EmailEnv {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
}

export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendEmail = (email: Email) => Promise<void>;

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export function emailSender(env: EmailEnv): SendEmail | null {
  const key = env.RESEND_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (!key || !from) return null;
  return async (email) => {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [email.to], subject: email.subject, text: email.text, html: email.html }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`the email service refused the message (HTTP ${res.status}): ${detail}`);
    }
  };
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The link points at the page itself; the token rides in the fragment, which browsers never send to a server. */
export function resetLink(origin: string, token: string): string {
  return `${origin}/#reset=${encodeURIComponent(token)}`;
}

export function resetEmail(to: string, link: string): Email {
  const text = [
    'Someone asked to reset the password for your 4-Way Chess account.',
    '',
    `Choose a new password here (the link works once, for one hour):`,
    link,
    '',
    "If that wasn't you, ignore this email. Your password stays the same.",
  ].join('\n');
  const html = `<p>Someone asked to reset the password for your 4-Way Chess account.</p>
<p><a href="${escapeHtml(link)}">Choose a new password</a>. The link works once, for one hour.</p>
<p>If that wasn't you, ignore this email. Your password stays the same.</p>`;
  return { to, subject: 'Reset your 4-Way Chess password', text, html };
}
