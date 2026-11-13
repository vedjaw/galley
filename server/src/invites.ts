import type { User } from './auth.ts';
import { applyAccessChange } from './collab.ts';
import { db } from './db.ts';
import { publish } from './events.ts';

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
