import type { User } from './auth.ts';
import { applyAccessChange } from './collab.ts';
import { db } from './db.ts';
import { publish } from './events.ts';
import { HttpError } from './util.ts';

export interface Invite {
  id: string;
  project_id: string;
  email: string;
  role: 'editor' | 'viewer';
  token: string;
  invited_by: string;
  created_at: Date;
}

export const findInvite = (token: string) => db.one<Invite>('SELECT * FROM invites WHERE token = $1', [token]);

/**
 * An invite belongs to the email it was sent to: anyone else holding the link (another account, or the owner
 * testing it) must not be able to use or discard it.
 */
export function requireInvitee(invite: Invite, user: User): void {
  if (user.email !== invite.email) {
    throw new HttpError(403, `This invite was sent to ${invite.email}, but you are signed in as ${user.email}. Sign in as ${invite.email} to answer it.`);
  }
}

export async function declineInvite(invite: Invite): Promise<void> {
  await db.query('DELETE FROM invites WHERE id = $1', [invite.id]);
  publish(invite.project_id, 'members');
}

/** Grants the invite's role (or none, for the owner) and consumes the invite. */
export async function acceptInvite(invite: Invite, user: User): Promise<void> {
  const project = await db.one<{ owner_id: string }>('SELECT owner_id FROM projects WHERE id = $1', [invite.project_id]);
  if (project && project.owner_id !== user.id) {
    await db.query(
      `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [invite.project_id, user.id, invite.role],
    );
    applyAccessChange(invite.project_id, user.id, invite.role);
  }
  await db.query('DELETE FROM invites WHERE id = $1', [invite.id]);
  publish(invite.project_id, 'members');
}
