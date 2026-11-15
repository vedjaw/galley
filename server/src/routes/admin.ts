import express from 'express';
import { zipSync } from 'fflate';
import { createResetLink, deleteAccount, deleteProjects } from '../accounts.ts';
import type { User } from '../auth.ts';
import { requireUser } from '../auth.ts';
import { config } from '../config.ts';
import { db } from '../db.ts';
import { publish } from '../events.ts';
import { collectProjectFiles } from '../fileops.ts';
import { mailEnabled, passwordResetMail, trySendMail } from '../mail.ts';
import { HttpError, publicOrigin } from '../util.ts';

/** Whether this account may use the admin page: its email is listed in ADMIN_EMAILS on the server. */
export const isAdmin = (user: User | undefined) => Boolean(user && config.adminEmails.includes(user.email));

/** Everyone else gets "not found", so the admin pages don't reveal that they exist. */
function requireAdmin(req: express.Request): User {
  const user = requireUser(req);
  if (!isAdmin(user)) throw new HttpError(404, 'Not found');
  return user;
}

export const adminRouter = express.Router();

adminRouter.get('/admin/overview', async (req, res) => {
  requireAdmin(req);
  const users = await db.query(
    `SELECT u.id, u.name, u.email, u.created_at,
            (SELECT count(*)::int FROM project_members m WHERE m.user_id = u.id AND m.role = 'owner') AS owns,
            (SELECT count(*)::int FROM project_members m WHERE m.user_id = u.id) AS projects,
            (SELECT max(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_sign_in
     FROM users u ORDER BY u.created_at`,
  );
  const projects = await db.query(
    `SELECT p.id, p.name, p.created_at, p.updated_at,
            (SELECT string_agg(u.name, ', ' ORDER BY m.created_at) FROM project_members m JOIN users u ON u.id = m.user_id
             WHERE m.project_id = p.id AND m.role = 'owner') AS owners,
            (SELECT count(*)::int FROM project_members m WHERE m.project_id = p.id) AS people,
            (SELECT count(*)::int FROM files f WHERE f.project_id = p.id) AS files,
            (SELECT coalesce(sum(f.size), 0)::int FROM files f WHERE f.project_id = p.id) AS size
     FROM projects p ORDER BY p.updated_at DESC`,
  );
  const invites = await db.query(
    `SELECT i.id, i.email, i.role, i.created_at, p.name AS project_name, u.name AS invited_by
     FROM invites i JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = i.invited_by ORDER BY i.created_at DESC`,
  );
  res.json({ users, projects, invites });
});

/** Emails the person a link to choose a new password; without email set up, the link comes back to pass on. */
adminRouter.post('/admin/users/:userId/reset', async (req, res) => {
  requireAdmin(req);
  const target = await db.one<{ id: string; email: string }>('SELECT id, email FROM users WHERE id = $1', [req.params.userId]);
  if (!target) throw new HttpError(404, 'User not found');
  const link = await createResetLink(target.id, publicOrigin(req));
  if (!mailEnabled()) return void res.json({ emailed: false, link });
  const error = await trySendMail(passwordResetMail(target.email, link));
  if (error) throw new HttpError(502, `The email could not be sent: ${error}`);
  res.json({ emailed: true, link: null });
});

adminRouter.delete('/admin/users/:userId', async (req, res) => {
  const admin = requireAdmin(req);
  if (req.params.userId === admin.id) throw new HttpError(400, 'Delete your own account from your profile menu instead');
  if (!(await db.one('SELECT 1 FROM users WHERE id = $1', [req.params.userId]))) throw new HttpError(404, 'User not found');
  await deleteAccount(req.params.userId);
  res.json({ ok: true });
});

adminRouter.delete('/admin/projects/:projectId', async (req, res) => {
  requireAdmin(req);
  if (!(await db.one('SELECT 1 FROM projects WHERE id = $1', [req.params.projectId]))) throw new HttpError(404, 'Project not found');
  await deleteProjects([req.params.projectId]);
  res.json({ ok: true });
});

adminRouter.get('/admin/projects/:projectId/download', async (req, res) => {
  requireAdmin(req);
  const project = await db.one<{ id: string; name: string }>('SELECT id, name FROM projects WHERE id = $1', [req.params.projectId]);
  if (!project) throw new HttpError(404, 'Project not found');
  const files = await collectProjectFiles(project.id);
  const archive = zipSync(Object.fromEntries(files.map((file) => [file.path, new Uint8Array(file.data)])));
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${project.name.replace(/[^\w.-]+/g, '_') || 'project'}.zip"` });
  res.send(Buffer.from(archive));
});

adminRouter.delete('/admin/invites/:inviteId', async (req, res) => {
  requireAdmin(req);
  const removed = await db.query<{ project_id: string }>('DELETE FROM invites WHERE id = $1 RETURNING project_id', [req.params.inviteId]);
  if (!removed.length) throw new HttpError(404, 'Invite not found');
  publish(removed[0].project_id, 'members');
  res.json({ ok: true });
});
