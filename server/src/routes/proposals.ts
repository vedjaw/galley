import express from 'express';
import { requireProject } from '../access.ts';
import type { User } from '../auth.ts';
import { requireUser } from '../auth.ts';
import { acceptProposal, authorView, listProposals, rejectProposal, reopenProposal, reviewData, revokeProposal, suggestEdit, summarizeProposal } from '../proposals.ts';
import { getFile } from '../store.ts';
import { HttpError, normalizeNewlines } from '../util.ts';

export const proposalsRouter = express.Router();

const noteOf = (body: unknown) => {
  const note = (body as { note?: unknown } | undefined)?.note;
  return typeof note === 'string' ? note.slice(0, 2000) : undefined;
};

/** Suggesting from the browser is for people who can edit: they choose to send a change for review instead of making it. */
async function suggestionTarget(projectId: string, fileId: string, user: User) {
  const { project } = await requireProject(projectId, user, 'editor');
  const file = await getFile(fileId);
  if (!file || file.project_id !== project.id || file.kind !== 'text') throw new HttpError(404, 'File not found');
  return { project, file };
}

/** The text to start suggesting from: the live file with your own pending browser suggestion on it. */
proposalsRouter.get('/projects/:projectId/files/:fileId/suggestion', async (req, res) => {
  const user = requireUser(req);
  const { project, file } = await suggestionTarget(req.params.projectId, req.params.fileId, user);
  const view = await authorView(project.id, file.path, user.id, false);
  res.json({ text: view.text ?? '', proposalId: view.pending?.id ?? null });
});

/** Sends what someone wrote in suggesting mode: `base` is the text they started from, `content` their version of it. */
proposalsRouter.post('/projects/:projectId/files/:fileId/suggestion', async (req, res) => {
  const user = requireUser(req);
  const { project, file } = await suggestionTarget(req.params.projectId, req.params.fileId, user);
  if (typeof req.body?.base !== 'string' || typeof req.body?.content !== 'string') throw new HttpError(400, 'Send the text you started from and your version');
  const outcome = await suggestEdit(project, { user, clientLabel: null }, file.path, normalizeNewlines(req.body.base), normalizeNewlines(req.body.content));
  res.status(201).json({ proposal: outcome.proposal && (await summarizeProposal(outcome.proposal)), note: outcome.note ?? null });
});

proposalsRouter.get('/projects/:projectId/proposals', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  const pending = await listProposals(project.id, { status: 'pending' });
  const recent = req.query.history ? await listProposals(project.id, { limit: 50 }) : [];
  res.json({ pending, history: recent.filter((proposal) => proposal.status !== 'pending') });
});

proposalsRouter.get('/projects/:projectId/proposals/:proposalId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  res.json(await reviewData(project, req.params.proposalId));
});

proposalsRouter.post('/projects/:projectId/proposals/:proposalId/accept', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  const content = typeof req.body?.content === 'string' ? req.body.content : undefined;
  const reviewedAgainst = typeof req.body?.reviewedAgainst === 'string' ? req.body.reviewedAgainst : undefined;
  const proposal = await acceptProposal(project, req.params.proposalId, user, { content, reviewedAgainst });
  res.json({ proposal: await summarizeProposal(proposal) });
});

proposalsRouter.post('/projects/:projectId/proposals/:proposalId/reject', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  res.json({ proposal: await summarizeProposal(await rejectProposal(project, req.params.proposalId, user, noteOf(req.body))) });
});

proposalsRouter.post('/projects/:projectId/proposals/:proposalId/revoke', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  res.json({ proposal: await summarizeProposal(await revokeProposal(project, req.params.proposalId, user, noteOf(req.body))) });
});

proposalsRouter.post('/projects/:projectId/proposals/:proposalId/reopen', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  res.json({ proposal: await summarizeProposal(await reopenProposal(project, req.params.proposalId)) });
});
