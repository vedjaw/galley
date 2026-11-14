import express from 'express';
import type { Role } from '../access.ts';
import { requireProject } from '../access.ts';
import { rateLimit, requireUser } from '../auth.ts';
import { applyAccessChange } from '../collab.ts';
import { db } from '../db.ts';
import { publish } from '../events.ts';
import type { Invite } from '../invites.ts';
import { acceptInvite, findInvite } from '../invites.ts';
import { mailEnabled, shareMail, trySendMail } from '../mail.ts';
import { HttpError, newId, normalizeEmail, publicOrigin, randomToken } from '../util.ts';

export const membersRouter = express.Router();

function memberRole(value: unknown): 'editor' | 'viewer' {
  if (value !== 'editor' && value !== 'viewer') throw new HttpError(400, 'Role must be "editor" or "viewer"');
  return value;
}

function notifyMember(projectId: string, userId: string, role: Role | null) {
  applyAccessChange(projectId, userId, role);
  publish(projectId, 'access', { role, removed: role === null }, userId);
  publish(projectId, 'members');
}

membersRouter.get('/projects/:projectId/members', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  const owner = await db.one('SELECT id, name, email FROM users WHERE id = $1', [project.owner_id]);
  const members = await db.query(
    `SELECT u.id, u.name, u.email, m.role, m.created_at FROM project_members m JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1 ORDER BY m.created_at`,
    [project.id],
  );
  const invites = role === 'owner'
    ? await db.query<Invite>('SELECT id, email, role, token, created_at FROM invites WHERE project_id = $1 ORDER BY created_at', [project.id])
    : [];
  res.json({ owner, members, invites });
});

/**
 * Adds an existing account right away; otherwise creates an invite that lets the person sign up (or sign in) and join.
 * Either way the reply carries a link for the owner to pass on, and with `send: true` Galley emails it as well.
 */
membersRouter.post('/projects/:projectId/members', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const email = normalizeEmail(req.body?.email);
  const role = memberRole(req.body?.role);
  const send = req.body?.send === true;
  if (send && !mailEnabled()) throw new HttpError(400, 'Email is not set up on this server. Copy the link instead.');
  if (send) rateLimit(`mail:${user.id}`, 40, 60 * 60 * 1000);
  const existing = await db.one<{ id: string; name: string; email: string }>('SELECT id, name, email FROM users WHERE email = $1', [email]);
  if (existing) {
    if (existing.id === project.owner_id) throw new HttpError(400, 'That person already owns this project');
    await db.query(
      `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [project.id, existing.id, role],
    );
    await db.query('DELETE FROM invites WHERE project_id = $1 AND email = $2', [project.id, email]);
    notifyMember(project.id, existing.id, role);
    const link = `${publicOrigin(req)}/project/${project.id}`;
    const emailError = send ? await trySendMail(shareMail({ to: email, inviter: user, projectName: project.name, role, link, hasAccount: true })) : null;
    res.status(201).json({ member: { ...existing, role }, link, emailed: send && !emailError, emailError });
    return;
  }
  const invite = await db.one<Invite>(
    `INSERT INTO invites (id, project_id, email, role, token, invited_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, email) DO UPDATE SET role = EXCLUDED.role
     RETURNING id, email, role, token, created_at`,
    [newId(), project.id, email, role, randomToken(24), user.id],
  );
  publish(project.id, 'members');
  const link = `${publicOrigin(req)}/invite/${invite!.token}`;
  const emailError = send ? await trySendMail(shareMail({ to: email, inviter: user, projectName: project.name, role, link, hasAccount: false })) : null;
  res.status(201).json({ invite, link, emailed: send && !emailError, emailError });
});

/** Emails a pending invite (again). */
membersRouter.post('/projects/:projectId/invites/:inviteId/send', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  if (!mailEnabled()) throw new HttpError(400, 'Email is not set up on this server');
  rateLimit(`mail:${user.id}`, 40, 60 * 60 * 1000);
  const invite = await db.one<Invite>('SELECT * FROM invites WHERE project_id = $1 AND id = $2', [project.id, req.params.inviteId]);
  if (!invite) throw new HttpError(404, 'Invite not found');
  const link = `${publicOrigin(req)}/invite/${invite.token}`;
  const error = await trySendMail(shareMail({ to: invite.email, inviter: user, projectName: project.name, role: invite.role, link, hasAccount: false }));
  if (error) throw new HttpError(502, `The email could not be sent: ${error}`);
  res.json({ ok: true });
});

membersRouter.patch('/projects/:projectId/members/:userId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const role = memberRole(req.body?.role);
  const updated = await db.query('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2 RETURNING user_id', [
    project.id,
    req.params.userId,
    role,
  ]);
  if (!updated.length) throw new HttpError(404, 'That person is not a member of this project');
  notifyMember(project.id, req.params.userId, role);
  res.json({ ok: true });
});

membersRouter.delete('/projects/:projectId/members/:userId', async (req, res) => {
  const user = requireUser(req);
  const leaving = req.params.userId === user.id;
  const { project } = await requireProject(req.params.projectId, user, leaving ? 'viewer' : 'owner');
  if (req.params.userId === project.owner_id) throw new HttpError(400, 'The owner cannot be removed from their own project');
  const removed = await db.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 RETURNING user_id', [project.id, req.params.userId]);
  if (!removed.length) throw new HttpError(404, 'That person is not a member of this project');
  notifyMember(project.id, req.params.userId, null);
  res.json({ ok: true });
});

membersRouter.patch('/projects/:projectId/invites/:inviteId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const updated = await db.query('UPDATE invites SET role = $3 WHERE project_id = $1 AND id = $2 RETURNING id', [
    project.id,
    req.params.inviteId,
    memberRole(req.body?.role),
  ]);
  if (!updated.length) throw new HttpError(404, 'Invite not found');
  publish(project.id, 'members');
  res.json({ ok: true });
});

membersRouter.delete('/projects/:projectId/invites/:inviteId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  await db.query('DELETE FROM invites WHERE project_id = $1 AND id = $2', [project.id, req.params.inviteId]);
  publish(project.id, 'members');
  res.json({ ok: true });
});

membersRouter.get('/invites/:token', async (req, res) => {
  const invite = await findInvite(req.params.token);
  if (!invite) throw new HttpError(404, 'This invite link is no longer valid');
  const details = await db.one<{ name: string; inviter: string }>(
    'SELECT p.name, u.name AS inviter FROM projects p JOIN users u ON u.id = $2 WHERE p.id = $1',
    [invite.project_id, invite.invited_by],
  );
  res.json({ projectName: details?.name, invitedBy: details?.inviter, role: invite.role, email: invite.email });
});

membersRouter.post('/invites/:token/accept', async (req, res) => {
  const user = requireUser(req);
  const invite = await findInvite(req.params.token);
  if (!invite) throw new HttpError(404, 'This invite link is no longer valid');
  await acceptInvite(invite, user);
  res.json({ projectId: invite.project_id });
});
