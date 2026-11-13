import express from 'express';
import type { User } from '../auth.ts';
import { createSession, destroySession, hashPassword, rateLimit, requireUser, validatePassword, verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { db, isUniqueViolation } from '../db.ts';
import { acceptInvite, findInvite } from '../invites.ts';
import { HttpError, newId, normalizeEmail, requireString } from '../util.ts';

export const authRouter = express.Router();

authRouter.get('/config', (_req, res) => {
  res.json({ registration: config.registration });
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
