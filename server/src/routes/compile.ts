import fs from 'node:fs';
import express from 'express';
import { requireProject } from '../access.ts';
import { requireUser } from '../auth.ts';
import { buildProject, logPath, pdfPath, synctexPath } from '../builds.ts';
import { HttpError } from '../util.ts';

export const compileRouter = express.Router();

compileRouter.post('/projects/:projectId/compile', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  const { summary } = await buildProject(project, { by: user });
  res.json({ build: summary });
});

compileRouter.get('/projects/:projectId/output.pdf', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  if (!fs.existsSync(pdfPath(project.id))) throw new HttpError(404, 'This project has not been compiled yet');
  res.set({ 'Cache-Control': 'no-store', 'Content-Disposition': 'inline; filename="output.pdf"' });
  res.sendFile(pdfPath(project.id));
});

compileRouter.get('/projects/:projectId/output.log', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  if (!fs.existsSync(logPath(project.id))) throw new HttpError(404, 'No log yet');
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
  res.sendFile(logPath(project.id));
});

compileRouter.get('/projects/:projectId/output.synctex', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  if (!fs.existsSync(synctexPath(project.id))) throw new HttpError(404, 'No SyncTeX data yet');
  // Stored gzipped; browsers inflate it transparently.
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'gzip' });
  res.sendFile(synctexPath(project.id));
});
