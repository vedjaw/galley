import express from 'express';
import { createApiToken, requireUser } from '../auth.ts';
import { db } from '../db.ts';
import { HttpError, requireString } from '../util.ts';

export const tokensRouter = express.Router();

tokensRouter.get('/tokens', async (req, res) => {
  const user = requireUser(req);
  const tokens = await db.query(
    'SELECT id, name, token_hint, created_at, last_used_at FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC',
    [user.id],
  );
  res.json({ tokens });
});

tokensRouter.post('/tokens', async (req, res) => {
  const user = requireUser(req);
  const name = requireString(req.body?.name, 'Token name', { max: 60 });
  const { id, token } = await createApiToken(user.id, name);
  res.status(201).json({ id, name, token });
});

tokensRouter.delete('/tokens/:tokenId', async (req, res) => {
  const user = requireUser(req);
  const removed = await db.query('DELETE FROM api_tokens WHERE id = $1 AND user_id = $2 RETURNING id', [req.params.tokenId, user.id]);
  if (!removed.length) throw new HttpError(404, 'Token not found');
  res.json({ ok: true });
});
