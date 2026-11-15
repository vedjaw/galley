import { forgetBuilds } from './builds.ts';
import { applyAccessChange, closeFileConnections } from './collab.ts';
import { db } from './db.ts';
import { publish } from './events.ts';
import { randomToken, sha256 } from './util.ts';

export const RESET_LINK_HOURS = 1;

/** Makes a one-time link to choose a new password, replacing any earlier one for the account. */
export async function createResetLink(userId: string, origin: string): Promise<string> {
  const token = randomToken(32);
  await db.query('DELETE FROM password_resets WHERE user_id = $1 OR expires_at < now()', [userId]);
  await db.query('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
    sha256(token),
    userId,
    new Date(Date.now() + RESET_LINK_HOURS * 60 * 60 * 1000),
  ]);
  return `${origin}/reset-password?token=${token}`;
}

/** Deletes projects with their files and builds, and sends everyone with one open back to their home page. */
export async function deleteProjects(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const files = await db.query<{ id: string }>('SELECT id FROM files WHERE project_id = ANY($1)', [ids]);
  await db.query('DELETE FROM projects WHERE id = ANY($1)', [ids]);
  for (const file of files) closeFileConnections(file.id);
  for (const id of ids) {
    await forgetBuilds(id);
    publish(id, 'access', { removed: true });
  }
}

/**
 * Deletes an account. Projects only it owns go with it (collaborators lose them), co-owned ones stay with their
 * other owners, and its comments and suggestions in other projects go too; open editors are disconnected.
 */
export async function deleteAccount(userId: string): Promise<void> {
  const owned = await db.query<{ id: string }>(
    `SELECT project_id AS id FROM project_members m WHERE user_id = $1 AND role = 'owner'
       AND NOT EXISTS (SELECT 1 FROM project_members o WHERE o.project_id = m.project_id AND o.user_id <> $1 AND o.role = 'owner')`,
    [userId],
  );
  const ownedIds = owned.map((project) => project.id);
  const memberships = (await db.query<{ project_id: string }>('SELECT project_id FROM project_members WHERE user_id = $1', [userId])).filter(
    ({ project_id }) => !ownedIds.includes(project_id),
  );
  await deleteProjects(ownedIds);
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
  for (const { project_id } of memberships) {
    applyAccessChange(project_id, userId, null);
    publish(project_id, 'members');
  }
}
