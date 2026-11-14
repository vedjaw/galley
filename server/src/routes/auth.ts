import express from 'express';
import type { User } from '../auth.ts';
import { createSession, destroySession, hashPassword, rateLimit, requireUser, validatePassword, verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { db, isUniqueViolation } from '../db.ts';
import { acceptInvite, findInvite } from '../invites.ts';
import { mailEnabled, passwordResetMail, trySendMail } from '../mail.ts';
import { HttpError, newId, normalizeEmail, publicOrigin, randomToken, requireString, sha256 } from '../util.ts';

const RESET_LINK_HOURS = 1;

export const authRouter = express.Router();

authRouter.get('/config', (_req, res) => {
  res.json({ registration: config.registration, mail: mailEnabled() });
});

authRouter.get('/auth/me', (req, res) => {
  res.json({ user: req.user ?? null });
});

authRouter.post('/auth/signup', async (req, res) => {
  rateLimit(`signup:${req.ip}`, 20, 60 * 60 * 1000);
  const email = normalizeEmail(req.body?.email);
  const name = requireString(req.body?.name, 'Name', { max: 80 });
  const password = validatePassword(req.body?.password);
  const inviteToken = typeof req.body?.invite === 'string' ? req.body.invite : null;
  const invite = inviteToken ? await findInvite(inviteToken) : null;
  if (inviteToken && !invite) throw new HttpError(400, 'This invite link is no longer valid');
  if (config.registration === 'invite' && !invite) {
    const { count } = (await db.one<{ count: number }>('SELECT count(*)::int AS count FROM users'))!;
    if (count > 0) throw new HttpError(403, 'Sign-up on this server is by invitation only. Ask a project owner for an invite link.');
  }
  const user: User = { id: newId(), email, name };
  try {
    await db.query('INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)', [user.id, email, name, await hashPassword(password)]);
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
    throw error;
  }
  if (invite) await acceptInvite(invite, user);
  await createSession(req, res, user.id);
  res.status(201).json({ user, projectId: invite?.project_id ?? null });
});

authRouter.post('/auth/login', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  rateLimit(`login:${req.ip}:${email}`, 10, 15 * 60 * 1000);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const row = await db.one<User & { password_hash: string }>('SELECT id, email, name, password_hash FROM users WHERE email = $1', [email]);
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new HttpError(401, 'Incorrect email or password');
  await createSession(req, res, row.id);
  res.json({ user: { id: row.id, email: row.email, name: row.name } });
});

/**
 * Emails a one-time link for choosing a new password. The answer is the same whether or not the account exists, so
 * the form cannot be used to find out who has one. Without email set up, the link goes to the server log instead.
 */
authRouter.post('/auth/forgot', async (req, res) => {
  rateLimit(`forgot:${req.ip}`, 10, 60 * 60 * 1000);
  const email = normalizeEmail(req.body?.email);
  rateLimit(`forgot:${email}`, 3, 60 * 60 * 1000);
  const user = await db.one<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  if (user) {
    const token = randomToken(32);
    await db.query('DELETE FROM password_resets WHERE user_id = $1 OR expires_at < now()', [user.id]);
    await db.query('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
      sha256(token),
      user.id,
      new Date(Date.now() + RESET_LINK_HOURS * 60 * 60 * 1000),
    ]);
    const link = `${publicOrigin(req)}/reset-password?token=${token}`;
    // Not awaited: how long the reply takes must not reveal whether an email went out.
    if (mailEnabled()) void trySendMail(passwordResetMail(email, link));
    else console.log(`[auth] Password reset link for ${email}, valid for ${RESET_LINK_HOURS} hour (email is not set up on this server): ${link}`);
  }
  res.json({ ok: true, mail: mailEnabled() });
});

/** Sets a new password from a reset link, signs out every other session, and signs this browser in. */
authRouter.post('/auth/reset', async (req, res) => {
  rateLimit(`reset:${req.ip}`, 20, 60 * 60 * 1000);
  const password = validatePassword(req.body?.password);
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  // Deleting the token first makes each link work exactly once, even if it is submitted twice at the same moment.
  const used = await db.one<{ user_id: string }>('DELETE FROM password_resets WHERE token_hash = $1 AND expires_at > now() RETURNING user_id', [sha256(token)]);
  const user = used ? await db.one<User>('SELECT id, email, name FROM users WHERE id = $1', [used.user_id]) : null;
  if (!user) throw new HttpError(400, 'This reset link is invalid or has expired. Ask for a new one.');
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, await hashPassword(password)]);
  await db.query('DELETE FROM password_resets WHERE user_id = $1', [user.id]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  await createSession(req, res, user.id);
  res.json({ user });
});

authRouter.post('/auth/logout', async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

authRouter.patch('/auth/me', async (req, res) => {
  const user = requireUser(req);
  if (req.body?.name !== undefined) {
    user.name = requireString(req.body.name, 'Name', { max: 80 });
    await db.query('UPDATE users SET name = $2 WHERE id = $1', [user.id, user.name]);
  }
  if (req.body?.newPassword !== undefined) {
    const row = await db.one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!row || !(await verifyPassword(String(req.body.currentPassword ?? ''), row.password_hash))) {
      throw new HttpError(400, 'Your current password is incorrect');
    }
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, await hashPassword(validatePassword(req.body.newPassword))]);
  }
  res.json({ user });
});
