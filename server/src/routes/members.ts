import express from 'express';
import type { Role } from '../access.ts';
import { requireProject } from '../access.ts';
import { photoVersion, rateLimit, requireUser } from '../auth.ts';
import { applyAccessChange } from '../collab.ts';
import { db } from '../db.ts';
import { publish } from '../events.ts';
import type { Invite } from '../invites.ts';
import { acceptInvite, declineInvite, findInvite, requireInvitee } from '../invites.ts';
import { mailEnabled, shareMail, trySendMail } from '../mail.ts';
import { HttpError, newId, normalizeEmail, publicOrigin, randomToken } from '../util.ts';

export const membersRouter = express.Router();

/** The role someone is invited with. Nobody is invited as an owner: they join first, then an owner promotes them. */
function inviteRole(value: unknown): 'editor' | 'viewer' {
  if (value === 'owner') throw new HttpError(400, 'Invite them as an editor or viewer. Once they have joined, you can make them an owner.');
  if (value !== 'editor' && value !== 'viewer') throw new HttpError(400, 'Role must be "editor" or "viewer"');
  return value;
}

function memberRole(value: unknown): Role {
  if (value !== 'owner' && value !== 'editor' && value !== 'viewer') throw new HttpError(400, 'Role must be "owner", "editor" or "viewer"');
  return value;
}

/** Matches a membership unless it is its project's last owner ($1 is the project, $2 the member). */
const NOT_LAST_OWNER = `(role <> 'owner' OR EXISTS (SELECT 1 FROM project_members o WHERE o.project_id = $1 AND o.user_id <> $2 AND o.role = 'owner'))`;

/** Explains why a change to someone's membership matched nothing: they are not a member, or the last owner. */
async function refuseChange(projectId: string, userId: string, lastOwner: string): Promise<never> {
  const member = await db.one('SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, userId]);
  throw member ? new HttpError(400, lastOwner) : new HttpError(404, 'That person is not a member of this project');
}

/** Changes a member's role, but never takes away the project's last owner. */
async function changeRole(projectId: string, userId: string, role: Role): Promise<void> {
  const updated = await db.query(
    `UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2 AND ($3 = 'owner' OR ${NOT_LAST_OWNER}) RETURNING user_id`,
    [projectId, userId, role],
  );
  if (!updated.length) await refuseChange(projectId, userId, 'A project needs at least one owner. Make someone else an owner first.');
}

function notifyMember(projectId: string, userId: string, role: Role | null) {
  applyAccessChange(projectId, userId, role);
  publish(projectId, 'access', { role, removed: role === null }, userId);
  publish(projectId, 'members');
}

membersRouter.get('/projects/:projectId/members', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  const withPhoto = <T extends { avatar_updated_at: Date | null }>({ avatar_updated_at, ...person }: T) => ({ ...person, photo: photoVersion(avatar_updated_at) });
  const members = await db.query<{ id: string; name: string; email: string; role: string; created_at: Date; avatar_updated_at: Date | null }>(
    `SELECT u.id, u.name, u.email, u.avatar_updated_at, m.role, m.created_at FROM project_members m JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1 ORDER BY m.role = 'owner' DESC, m.created_at`,
    [project.id],
  );
  const invites = role === 'owner'
    ? await db.query(
        `SELECT i.id, i.email, i.role, i.token, i.created_at, (u.id IS NOT NULL) AS has_account
         FROM invites i LEFT JOIN users u ON u.email = i.email WHERE i.project_id = $1 ORDER BY i.created_at`,
        [project.id],
      )
    : [];
  res.json({ members: members.map(withPhoto), invites });
});

/**
 * Invites someone by email. They answer it (accept or decline) from the link, which the owner copies or Galley
 * emails with `send: true`, or from their home page once signed in with that email. Someone who already has access
 * just gets the new role, unless they are an owner: ownership changes only from the list of people.
 */
membersRouter.post('/projects/:projectId/members', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const email = normalizeEmail(req.body?.email);
  const role = inviteRole(req.body?.role);
  const send = req.body?.send === true;
  if (send && !mailEnabled()) throw new HttpError(400, 'Email is not set up on this server. Copy the link instead.');
  const account = await db.one<{ id: string; name: string; email: string }>('SELECT id, name, email FROM users WHERE email = $1', [email]);
  const current = account && (await db.one<{ role: Role }>('SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2', [project.id, account.id]));
  if (current?.role === 'owner') throw new HttpError(400, `${account?.id === user.id ? 'You are' : 'That person is'} already an owner of this project`);
  if (account && current) {
    await db.query(`UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2 AND role <> 'owner'`, [project.id, account.id, role]);
    notifyMember(project.id, account.id, role);
    res.json({ member: { ...account, role }, link: `${publicOrigin(req)}/project/${project.id}`, emailed: false, emailError: null });
    return;
  }
  if (send) rateLimit(`mail:${user.id}`, 40, 60 * 60 * 1000);
  const invite = await db.one<Invite>(
    `INSERT INTO invites (id, project_id, email, role, token, invited_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, email) DO UPDATE SET role = EXCLUDED.role
     RETURNING id, email, role, token, created_at`,
    [newId(), project.id, email, role, randomToken(24), user.id],
  );
  publish(project.id, 'members');
  const link = `${publicOrigin(req)}/invite/${invite!.token}`;
  const emailError = send ? await trySendMail(shareMail({ to: email, inviter: user, projectName: project.name, role, link, hasAccount: Boolean(account) })) : null;
  res.status(201).json({ invite: { ...invite, has_account: Boolean(account) }, link, emailed: send && !emailError, emailError });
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

/**
 * Changes a member's role. Owners are equals: any of them can make a member an owner or change another owner's role
 * or their own, as long as the project keeps an owner. With `transfer`, the caller hands the project over: the
 * member becomes an owner and the caller an editor.
 */
membersRouter.patch('/projects/:projectId/members/:userId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const role = memberRole(req.body?.role);
  const transfer = req.body?.transfer === true;
  if (transfer && (role !== 'owner' || req.params.userId === user.id)) throw new HttpError(400, 'Ownership can only be transferred to another member');
  await changeRole(project.id, req.params.userId, role);
  notifyMember(project.id, req.params.userId, role);
  if (transfer) {
    await changeRole(project.id, user.id, 'editor');
    notifyMember(project.id, user.id, 'editor');
  }
  res.json({ ok: true });
});

membersRouter.delete('/projects/:projectId/members/:userId', async (req, res) => {
  const user = requireUser(req);
  const leaving = req.params.userId === user.id;
  const { project } = await requireProject(req.params.projectId, user, leaving ? 'viewer' : 'owner');
  const removed = await db.query(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 AND ${NOT_LAST_OWNER} RETURNING user_id`, [
    project.id,
    req.params.userId,
  ]);
  // Only an owner leaving can be the last one: whoever removes someone else is an owner too.
  if (!removed.length) await refuseChange(project.id, req.params.userId, 'You are the only owner. Make someone else an owner before you leave, or delete the project.');
  notifyMember(project.id, req.params.userId, null);
  res.json({ ok: true });
});

membersRouter.patch('/projects/:projectId/invites/:inviteId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const updated = await db.query('UPDATE invites SET role = $3 WHERE project_id = $1 AND id = $2 RETURNING id', [
    project.id,
    req.params.inviteId,
    inviteRole(req.body?.role),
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
  // Never the invited address: anyone holding the link may see this. A signed-in visitor only learns whether it is theirs.
  res.json({ projectName: details?.name, invitedBy: details?.inviter, role: invite.role, forYou: req.user ? req.user.email === invite.email : null });
});

membersRouter.post('/invites/:token/accept', async (req, res) => {
  const user = requireUser(req);
  const invite = await findInvite(req.params.token);
  if (!invite) throw new HttpError(404, 'This invite link is no longer valid');
  requireInvitee(invite, user);
  await acceptInvite(invite, user);
  res.json({ projectId: invite.project_id });
});

membersRouter.post('/invites/:token/decline', async (req, res) => {
  const user = requireUser(req);
  const invite = await findInvite(req.params.token);
  if (!invite) throw new HttpError(404, 'This invite link is no longer valid');
  requireInvitee(invite, user);
  await declineInvite(invite);
  res.json({ ok: true });
});

/** Invitations waiting for the signed-in account, so a lost or broken link is never the only way in. */
membersRouter.get('/invites', async (req, res) => {
  const user = requireUser(req);
  const invites = await db.query(
    `SELECT i.token, i.role, i.created_at, p.id AS project_id, p.name AS project_name, u.name AS invited_by
     FROM invites i JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = i.invited_by
     WHERE i.email = $1 ORDER BY i.created_at DESC`,
    [user.email],
  );
  res.json({ invites });
});
