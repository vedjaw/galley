import express from 'express';
import { requireProject } from '../access.ts';
import { requireUser } from '../auth.ts';
import { addReply, createThread, deleteReply, deleteThread, listThreads, setResolved } from '../comments.ts';
import { getFile } from '../store.ts';
import { HttpError } from '../util.ts';

/** Every member can read and write comments; resolving and deleting are checked per thread. */
export const commentsRouter = express.Router();

commentsRouter.get('/projects/:projectId/comments', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  res.json({ threads: await listThreads(project.id) });
});

/**
 * Starts a thread on `quote`, the selected text, matched nearest to the character offset `from`. Without a fileId,
 * the thread is a general comment on the whole project.
 */
commentsRouter.post('/projects/:projectId/comments', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  if (req.body?.fileId === undefined || req.body?.fileId === null) {
    res.status(201).json({ thread: await createThread(project, null, { user, clientLabel: null }, { quote: '', body: req.body?.body }) });
    return;
  }
  const file = await getFile(String(req.body.fileId));
  if (!file || file.project_id !== project.id) throw new HttpError(404, 'File not found');
  const from = Number(req.body?.from);
  const quote = typeof req.body?.quote === 'string' ? req.body.quote : '';
  const thread = await createThread(project, file, { user, clientLabel: null }, { quote, near: Number.isFinite(from) ? from : 0, body: req.body?.body });
  res.status(201).json({ thread });
});

commentsRouter.post('/projects/:projectId/comments/:threadId/replies', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  res.status(201).json({ thread: await addReply(project, req.params.threadId, { user, clientLabel: null }, req.body?.body) });
});

commentsRouter.post('/projects/:projectId/comments/:threadId/resolve', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  res.json({ thread: await setResolved(project, role, req.params.threadId, user, req.body?.resolved !== false) });
});

commentsRouter.delete('/projects/:projectId/comments/:threadId', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  await deleteThread(project, role, req.params.threadId, user);
  res.json({ ok: true });
});

commentsRouter.delete('/projects/:projectId/comments/:threadId/replies/:commentId', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  await deleteReply(project, role, req.params.threadId, req.params.commentId, user);
  res.json({ ok: true });
});
