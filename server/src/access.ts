import type { User } from './auth.ts';
import { db } from './db.ts';
import type { Project } from './store.ts';
import { HttpError } from './util.ts';

/** Everyone with access, owners included, is a row in project_members; a project always keeps at least one owner. */
export type Role = 'owner' | 'editor' | 'viewer';

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export const canEdit = (role: Role) => RANK[role] >= RANK.editor;

export async function getProjectAccess(projectId: string, userId: string): Promise<{ project: Project; role: Role } | null> {
  const row = await db.one<Project & { member_role: Role }>(
    `SELECT p.*, m.role AS member_role FROM projects p
     JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
     WHERE p.id = $1`,
    [projectId, userId],
  );
  if (!row) return null;
  const { member_role: role, ...project } = row;
  return { project, role };
}

export async function requireProject(projectId: string, user: User, minRole: Role): Promise<{ project: Project; role: Role }> {
  const access = await getProjectAccess(projectId, user.id);
  if (!access) throw new HttpError(404, 'Project not found');
  if (RANK[access.role] < RANK[minRole]) {
    throw new HttpError(403, minRole === 'owner' ? 'Only a project owner can do that' : 'You have view-only access to this project');
  }
  return access;
}
