import crypto from 'node:crypto';
import express from 'express';
import type { User } from '../auth.ts';
import { createSession, destroySession, hashPassword, photoVersion, rateLimit, requireUser, validatePassword, verifyPassword } from '../auth.ts';
import { forgetBuilds } from '../builds.ts';
import { applyAccessChange, closeFileConnections } from '../collab.ts';
import { config } from '../config.ts';
import { db, isUniqueViolation } from '../db.ts';
import { publish } from '../events.ts';
import type { Invite } from '../invites.ts';
import { acceptInvite, findInvite } from '../invites.ts';
import { loginCodeMail, mailEnabled, passwordResetMail, signupCodeMail, trySendMail } from '../mail.ts';
import { HttpError, newId, normalizeEmail, publicOrigin, randomToken, requireString, sha256 } from '../util.ts';

const RESET_LINK_HOURS = 1;
/** How long an emailed code (for signing up or signing in) works, and how many wrong tries it survives. */
const CODE_MINUTES = 15;
const CODE_TRIES = 5;
const CODE_GONE = 'That code has expired or was tried too often. Ask for a new one.';

const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

export const authRouter = express.Router();

authRouter.get('/config', (_req, res) => {
  res.json({ registration: config.registration, mail: mailEnabled() });
});

authRouter.get('/auth/me', (req, res) => {
  res.json({ user: req.user ?? null });
});

/**
 * Who may create an account: anyone while registration is open; otherwise the very first person, or someone holding
 * an invite for the address they sign up with. A wrong address gets no hint of the right one.
 */
async function checkSignupAllowed(email: string, inviteToken: string | null): Promise<Invite | null> {
  const invite = inviteToken ? await findInvite(inviteToken) : null;
  if (inviteToken && !invite) throw new HttpError(400, 'This invite link is no longer valid');
  if (invite && invite.email !== email) throw new HttpError(403, 'This invite isn’t for this email address. Use the address the invitation was sent to.');
  if (config.registration === 'invite' && !invite) {
    const { count } = (await db.one<{ count: number }>('SELECT count(*)::int AS count FROM users'))!;
    if (count > 0) throw new HttpError(403, 'Sign-up on this server is by invitation only. Ask a project owner for an invite link.');
  }
  return invite;
}

/**
 * Uses up an emailed code: a sign-up code (email_codes, by address) or a sign-in code (login_codes, by account).
 * A code dies after a few wrong tries or when it expires.
 */
async function consumeCode(table: 'email_codes' | 'login_codes', key: string, code: string): Promise<void> {
  const column = table === 'email_codes' ? 'email' : 'user_id';
  const used = await db.one(
    `DELETE FROM ${table} WHERE ${column} = $1 AND code_hash = $2 AND expires_at > now() AND attempts < $3 RETURNING 1`,
    [key, sha256(code), CODE_TRIES],
  );
  if (used) return;
  const row = await db.one<{ attempts: number; expired: boolean }>(
    `UPDATE ${table} SET attempts = attempts + 1 WHERE ${column} = $1 RETURNING attempts, expires_at <= now() AS expired`,
    [key],
  );
  if (!row || row.expired || row.attempts > CODE_TRIES) throw new HttpError(400, CODE_GONE);
  throw new HttpError(400, 'That code isn’t right. Check the email and try again.');
}

/**
 * Step one of signing up: emails a code to the address, so nobody can create an account for an address they cannot
 * read (an invite link alone is not enough). Without email set up, the code goes to the server log.
 */
authRouter.post('/auth/signup/code', async (req, res) => {
  rateLimit(`signup-code:${req.ip}`, 20, 60 * 60 * 1000);
  const email = normalizeEmail(req.body?.email);
  rateLimit(`signup-code:${email}`, 5, 60 * 60 * 1000);
  await checkSignupAllowed(email, typeof req.body?.invite === 'string' ? req.body.invite : null);
  if (await db.one('SELECT 1 FROM users WHERE email = $1', [email])) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
  const code = newCode();
  await db.query(
    `INSERT INTO email_codes (email, code_hash, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at, created_at = now()`,
    [email, sha256(code), new Date(Date.now() + CODE_MINUTES * 60 * 1000)],
  );
  if (mailEnabled()) {
    const error = await trySendMail(signupCodeMail(email, code, CODE_MINUTES));
    if (error) throw new HttpError(502, `The code could not be emailed: ${error}`);
  } else {
    console.log(`[auth] Sign-up code for ${email}: ${code}, valid for ${CODE_MINUTES} minutes (email is not set up on this server)`);
  }
  res.json({ ok: true, mail: mailEnabled() });
});

/** Step two: creates the account with the emailed code, and joins the project if it came from an invite. */
authRouter.post('/auth/signup', async (req, res) => {
  rateLimit(`signup:${req.ip}`, 20, 60 * 60 * 1000);
  const email = normalizeEmail(req.body?.email);
  const name = requireString(req.body?.name, 'Name', { max: 80 });
  const password = validatePassword(req.body?.password);
  const invite = await checkSignupAllowed(email, typeof req.body?.invite === 'string' ? req.body.invite : null);
  await consumeCode('email_codes', email, typeof req.body?.code === 'string' ? req.body.code.trim() : '');
  const user: User = { id: newId(), email, name, photo: null };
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

/** Signs in with the password, or with a code from /auth/login/code instead. */
authRouter.post('/auth/login', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  rateLimit(`login:${req.ip}:${email}`, 10, 15 * 60 * 1000);
  const row = await db.one<User & { password_hash: string; avatar_updated_at: Date | null }>(
    'SELECT id, email, name, password_hash, avatar_updated_at FROM users WHERE email = $1',
    [email],
  );
  if (typeof req.body?.code === 'string') {
    // An unknown address gets the same answer as a used-up code.
    if (!row) throw new HttpError(400, CODE_GONE);
    await consumeCode('login_codes', row.id, req.body.code.trim());
  } else {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!row || !(await verifyPassword(password, row.password_hash))) throw new HttpError(401, 'Incorrect email or password');
  }
  await createSession(req, res, row.id);
  res.json({ user: { id: row.id, email: row.email, name: row.name, photo: photoVersion(row.avatar_updated_at) } });
});

/**
 * Emails a one-time code for signing in without the password, for when it is forgotten. Like the reset form, it
 * answers the same whether or not the account exists. Without email set up, the code goes to the server log.
 */
authRouter.post('/auth/login/code', async (req, res) => {
  rateLimit(`login-code:${req.ip}`, 20, 60 * 60 * 1000);
  const email = normalizeEmail(req.body?.email);
  rateLimit(`login-code:${email}`, 5, 60 * 60 * 1000);
  const user = await db.one<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  if (user) {
    const code = newCode();
    await db.query(
      `INSERT INTO login_codes (user_id, code_hash, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at, created_at = now()`,
      [user.id, sha256(code), new Date(Date.now() + CODE_MINUTES * 60 * 1000)],
    );
    // Not awaited: how long the reply takes must not reveal whether an email went out.
    if (mailEnabled()) void trySendMail(loginCodeMail(email, code, CODE_MINUTES));
    else console.log(`[auth] Sign-in code for ${email}: ${code}, valid for ${CODE_MINUTES} minutes (email is not set up on this server)`);
  }
  res.json({ ok: true, mail: mailEnabled() });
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
  const row = used ? await db.one<User & { avatar_updated_at: Date | null }>('SELECT id, email, name, avatar_updated_at FROM users WHERE id = $1', [used.user_id]) : null;
  if (!row) throw new HttpError(400, 'This reset link is invalid or has expired. Ask for a new one.');
  const user: User = { id: row.id, email: row.email, name: row.name, photo: photoVersion(row.avatar_updated_at) };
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

// Profile photos are small raster images, recognised by their first bytes rather than by the declared type.
const PHOTO_TYPES: [string, (bytes: Buffer) => boolean][] = [
  ['image/png', (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/jpeg', (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ['image/webp', (bytes) => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'],
  ['image/gif', (bytes) => bytes.subarray(0, 4).toString('latin1') === 'GIF8'],
];

authRouter.put('/auth/me/photo', express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
  const user = requireUser(req);
  const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const type = PHOTO_TYPES.find(([, matches]) => matches(bytes))?.[0];
  if (!type) throw new HttpError(400, 'Choose a PNG, JPEG, WebP or GIF image');
  const row = await db.one<{ avatar_updated_at: Date }>(
    'UPDATE users SET avatar = $2, avatar_type = $3, avatar_updated_at = now() WHERE id = $1 RETURNING avatar_updated_at',
    [user.id, bytes, type],
  );
  res.json({ user: { ...user, photo: photoVersion(row!.avatar_updated_at) } });
});

authRouter.delete('/auth/me/photo', async (req, res) => {
  const user = requireUser(req);
  await db.query('UPDATE users SET avatar = NULL, avatar_type = NULL, avatar_updated_at = NULL WHERE id = $1', [user.id]);
  res.json({ user: { ...user, photo: null } });
});

authRouter.get('/users/:userId/photo', async (req, res) => {
  requireUser(req);
  const row = await db.one<{ avatar: Uint8Array | null; avatar_type: string | null }>('SELECT avatar, avatar_type FROM users WHERE id = $1', [req.params.userId]);
  if (!row?.avatar || !row.avatar_type) {
    res.set('Cache-Control', 'private, max-age=300');
    throw new HttpError(404, 'No photo');
  }
  // Links carry the photo's version (?v=), which changes with the photo, so browsers may keep each version.
  res.set({
    'Content-Type': row.avatar_type,
    'Cache-Control': req.query.v ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(Buffer.from(row.avatar));
});

/**
 * Deletes the signed-in account after checking its password. Projects only it owns go with it (collaborators lose
 * them), co-owned ones stay with their other owners, and its comments and suggestions in other projects go too;
 * open editors are disconnected.
 */
authRouter.post('/auth/me/delete', async (req, res) => {
  const user = requireUser(req);
  rateLimit(`delete:${user.id}`, 5, 15 * 60 * 1000);
  const row = await db.one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [user.id]);
  if (!row || !(await verifyPassword(String(req.body?.password ?? ''), row.password_hash))) throw new HttpError(400, 'That password is incorrect');
  const owned = await db.query<{ id: string }>(
    `SELECT project_id AS id FROM project_members m WHERE user_id = $1 AND role = 'owner'
       AND NOT EXISTS (SELECT 1 FROM project_members o WHERE o.project_id = m.project_id AND o.user_id <> $1 AND o.role = 'owner')`,
    [user.id],
  );
  const ownedIds = owned.map((project) => project.id);
  const ownedFiles = owned.length ? await db.query<{ id: string }>('SELECT id FROM files WHERE project_id = ANY($1)', [ownedIds]) : [];
  const memberships = (await db.query<{ project_id: string }>('SELECT project_id FROM project_members WHERE user_id = $1', [user.id])).filter(
    ({ project_id }) => !ownedIds.includes(project_id),
  );
  if (owned.length) await db.query('DELETE FROM projects WHERE id = ANY($1)', [ownedIds]);
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
  for (const file of ownedFiles) closeFileConnections(file.id);
  for (const project of owned) {
    await forgetBuilds(project.id);
    publish(project.id, 'access', { removed: true });
  }
  for (const { project_id } of memberships) {
    applyAccessChange(project_id, user.id, null);
    publish(project_id, 'members');
  }
  await destroySession(req, res);
  res.json({ ok: true });
});
