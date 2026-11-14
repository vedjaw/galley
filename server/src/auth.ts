import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError, newId, randomToken, sha256 } from './util.ts';

export interface User {
  id: string;
  email: string;
  name: string;
  /** Changes whenever the profile photo does; null without a photo. */
  photo?: string | null;
}

export const photoVersion = (updatedAt: Date | string | null | undefined) => (updatedAt ? String(new Date(updatedAt).getTime()) : null);

export interface TokenAuth {
  user: User;
  tokenId: string;
  tokenName: string;
}

export const SESSION_COOKIE = 'galley_session';
export const API_TOKEN_PREFIX = 'glly_';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;

function scrypt(password: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LENGTH, { ...params, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT_PARAMS);
  const { N, r, p } = SCRYPT_PARAMS;
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function validatePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (value.length > 200) throw new HttpError(400, 'Password is too long');
  return value;
}

export function parseCookies(header: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header?.split(';') ?? []) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const value = part.slice(eq + 1).trim();
    try {
      cookies[part.slice(0, eq).trim()] = decodeURIComponent(value);
    } catch {
      cookies[part.slice(0, eq).trim()] = value;
    }
  }
  return cookies;
}

export async function createSession(req: Request, res: Response, userId: string): Promise<void> {
  const token = randomToken();
  const expires = new Date(Date.now() + config.sessionDays * 24 * 60 * 60 * 1000);
  await db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [sha256(token), userId, expires]);
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: req.secure, expires, path: '/' });
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export async function userFromCookieHeader(header: string | null | undefined): Promise<User | null> {
  const token = parseCookies(header)[SESSION_COOKIE];
  if (!token) return null;
  const row = await db.one<User & { avatar_updated_at: Date | null }>(
    `SELECT u.id, u.email, u.name, u.avatar_updated_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  return row && { id: row.id, email: row.email, name: row.name, photo: photoVersion(row.avatar_updated_at) };
}

export async function sessionMiddleware(req: Request, _res: Response, next: NextFunction): Promise<void> {
  req.user = (await userFromCookieHeader(req.headers.cookie)) ?? undefined;
  next();
}

export function requireUser(req: Request): User {
  if (!req.user) throw new HttpError(401, 'Please sign in');
  return req.user;
}

/** Cookie-authenticated writes must carry a header that cross-site forms cannot send. */
export function csrfGuard(req: Request, _res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('x-requested-with') === 'galley') return next();
  next(new HttpError(403, 'Missing X-Requested-With header'));
}

export async function createApiToken(userId: string, name: string): Promise<{ id: string; token: string }> {
  const token = API_TOKEN_PREFIX + randomToken(24);
  const id = newId();
  const hint = `${token.slice(0, 9)}…${token.slice(-4)}`;
  await db.query('INSERT INTO api_tokens (id, user_id, name, token_hash, token_hint) VALUES ($1, $2, $3, $4, $5)', [
    id,
    userId,
    name,
    sha256(token),
    hint,
  ]);
  return { id, token };
}

const lastUsedWrites = new Map<string, number>();

export async function userFromApiToken(token: string): Promise<TokenAuth | null> {
  if (!token.startsWith(API_TOKEN_PREFIX)) return null;
  const row = await db.one<User & { token_id: string; token_name: string }>(
    `SELECT u.id, u.email, u.name, t.id AS token_id, t.name AS token_name
     FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`,
    [sha256(token)],
  );
  if (!row) return null;
  const now = Date.now();
  if ((lastUsedWrites.get(row.token_id) ?? 0) < now - 60_000) {
    lastUsedWrites.set(row.token_id, now);
    await db.query('UPDATE api_tokens SET last_used_at = now() WHERE id = $1', [row.token_id]);
  }
  return { user: { id: row.id, email: row.email, name: row.name }, tokenId: row.token_id, tokenName: row.token_name };
}

const attempts = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, max: number, windowMs: number): void {
  const now = Date.now();
  const bucket = attempts.get(key);
  if (!bucket || bucket.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  bucket.count += 1;
  if (bucket.count > max) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of attempts) if (bucket.resetAt < now) attempts.delete(key);
}, 10 * 60 * 1000).unref();
