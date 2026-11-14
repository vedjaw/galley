import nodemailer from 'nodemailer';
import { config } from './config.ts';

/**
 * Outgoing email (share invites and password resets) over SMTP. Set SMTP_HOST, SMTP_USER and SMTP_PASSWORD; for
 * Gmail that is smtp.gmail.com and an app password. Without them Galley still works: owners copy share links by
 * hand, and password-reset links are written to the server log for whoever runs the server.
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}

interface Transport {
  sendMail(message: Mail & { from?: string }): Promise<unknown>;
}

let transport: Transport | null = config.mail
  ? nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      // Port 465 speaks TLS from the start; other ports (587) upgrade with STARTTLS.
      secure: config.mail.port === 465,
      auth: { user: config.mail.user, pass: config.mail.password },
    })
  : null;

export const mailEnabled = () => transport !== null;

export async function sendMail(mail: Mail): Promise<void> {
  if (!transport) throw new Error('Email is not set up on this server');
  await transport.sendMail({ ...mail, from: config.mail?.from });
}

/** Sends a message and reports a failure as text instead of throwing, for callers that can fall back to a link. */
export async function trySendMail(mail: Mail): Promise<string | null> {
  try {
    await sendMail(mail);
    return null;
  } catch (error) {
    console.warn(`[mail] Sending "${mail.subject}" to ${mail.to} failed:`, (error as Error).message);
    return (error as Error).message;
  }
}

/** For tests: keeps outgoing messages in the returned list instead of sending them. */
export function captureMail(): Mail[] {
  const sent: Mail[] = [];
  transport = {
    async sendMail(message) {
      sent.push(message);
    },
  };
  return sent;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A short message: paragraphs around one link, as plain text and as simple HTML. */
function compose(to: string, subject: string, before: string[], link: { url: string; label: string }, after: string[], replyTo?: string): Mail {
  const text = [...before, link.url, ...after].join('\n\n');
  const paragraph = (line: string) => `<p>${escapeHtml(line)}</p>`;
  const html = [...before.map(paragraph), `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>`, ...after.map(paragraph)].join('\n');
  return { to, subject, text, html, replyTo };
}

/** Tells someone they were given access to a project, or invites them to create an account and join it. */
export function shareMail(options: {
  to: string;
  inviter: { name: string; email: string };
  projectName: string;
  role: 'editor' | 'viewer';
  link: string;
  hasAccount: boolean;
}): Mail {
  const { to, inviter, projectName, role, link, hasAccount } = options;
  const verb = role === 'editor' ? 'edit' : 'view';
  const who = `${inviter.name} (${inviter.email})`;
  if (hasAccount) {
    return compose(
      to,
      `${inviter.name} invited you to “${projectName}” on Galley`,
      [`${who} invited you to ${verb} “${projectName}” on Galley.`, 'Open this link to accept or decline the invitation:'],
      { url: link, label: 'View the invitation' },
      [`It also waits under Pending invitations on your Galley home page when you sign in as ${to}.`],
      inviter.email,
    );
  }
  return compose(
    to,
    `${inviter.name} invited you to “${projectName}” on Galley`,
    [
      `${who} invited you to ${verb} “${projectName}” on Galley, a shared LaTeX editor.`,
      'Open this link to create your account, or to sign in if you already have one, and you will join the project:',
    ],
    { url: link, label: 'Accept the invite' },
    ['The link works once. If you were not expecting this invite, you can ignore this email.'],
    inviter.email,
  );
}

export function signupCodeMail(to: string, code: string, minutes: number): Mail {
  return codeMail(
    to,
    `${code} is your Galley code`,
    `Your code to finish creating a Galley account for ${to} is:`,
    code,
    `It works for ${minutes} minutes. If you did not try to create an account, you can ignore this email.`,
  );
}

export function loginCodeMail(to: string, code: string, minutes: number): Mail {
  return codeMail(
    to,
    `${code} is your Galley sign-in code`,
    `Your code to sign in to Galley as ${to} is:`,
    code,
    `It works for ${minutes} minutes. If you did not ask for it, ignore this email: nobody can sign in as you without this code or your password.`,
  );
}

/** A short email around a one-time code. The code is in the subject too, so it shows in notifications. */
function codeMail(to: string, subject: string, before: string, code: string, after: string): Mail {
  return {
    to,
    subject,
    text: [before, code, after].join('\n\n'),
    html: `<p>${escapeHtml(before)}</p>\n<p style="font-size:24px;font-weight:bold;letter-spacing:4px">${code}</p>\n<p>${escapeHtml(after)}</p>`,
  };
}

export function passwordResetMail(to: string, link: string): Mail {
  return compose(
    to,
    'Reset your Galley password',
    [`Someone asked to reset the password for ${to} on Galley. To choose a new password, open this link within an hour:`],
    { url: link, label: 'Choose a new password' },
    ['If that was not you, ignore this email. Your password stays the same.'],
  );
}
