import express from 'express';
import { requireProject } from '../access.ts';
import { requireUser } from '../auth.ts';
import { readText } from '../collab.ts';
import { config } from '../config.ts';
import { db } from '../db.ts';
import { publish } from '../events.ts';
import { deleteFile, upsertUploadedFile } from '../fileops.ts';
import { getFile, insertTextFile, readBinary, renameFile } from '../store.ts';
import { HttpError, mimeTypeFor, normalizeNewlines, normalizePath } from '../util.ts';

export const filesRouter = express.Router();

async function fileInProject(projectId: string, fileId: string) {
  const file = await getFile(fileId);
  if (!file || file.project_id !== projectId) throw new HttpError(404, 'File not found');
  return file;
}

filesRouter.post('/projects/:projectId/files', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  const path = normalizePath(req.body?.path);
  const content = typeof req.body?.content === 'string' ? normalizeNewlines(req.body.content) : '';
  const file = await insertTextFile(project.id, path, content);
  publish(project.id, 'files');
  res.status(201).json({ file });
});

filesRouter.put('/projects/:projectId/upload', express.raw({ type: () => true, limit: config.maxUploadBytes }), async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  const path = normalizePath(req.query.path);
  const file = await upsertUploadedFile(project.id, path, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  res.json({ file });
});

filesRouter.patch('/projects/:projectId/files/:fileId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  const file = await fileInProject(project.id, req.params.fileId);
  const path = normalizePath(req.body?.path);
  await renameFile(file, path);
  if (project.main_file === file.path) {
    await db.query('UPDATE projects SET main_file = $2 WHERE id = $1', [project.id, path]);
    publish(project.id, 'project');
  }
  publish(project.id, 'files');
  res.json({ file: await getFile(file.id) });
});

filesRouter.delete('/projects/:projectId/files/:fileId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'editor');
  await deleteFile(await fileInProject(project.id, req.params.fileId));
  res.json({ ok: true });
});

filesRouter.get('/projects/:projectId/files/:fileId/raw', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  const file = await fileInProject(project.id, req.params.fileId);
  const body = file.kind === 'text' ? Buffer.from(await readText(file.id), 'utf8') : ((await readBinary(file.id)) ?? Buffer.alloc(0));
  const name = file.path.split('/').pop()!.replace(/"/g, '');
  const inline = req.query.download === undefined && /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)/.test(mimeTypeFor(file.path, file.kind === 'text'));
  res.set({
    'Content-Type': mimeTypeFor(file.path, file.kind === 'text'),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
    // User uploads are served from our origin, so never let them run as a page.
    'Content-Security-Policy': 'sandbox',
    'Cache-Control': 'private, no-cache',
  });
  res.send(body);
});
