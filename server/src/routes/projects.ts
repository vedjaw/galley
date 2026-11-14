import express from 'express';
import { unzipSync, zipSync } from 'fflate';
import { requireProject } from '../access.ts';
import { requireUser } from '../auth.ts';
import { forgetBuilds, latestBuild } from '../builds.ts';
import { closeFileConnections } from '../collab.ts';
import { config } from '../config.ts';
import { db } from '../db.ts';
import { publish, subscribe } from '../events.ts';
import { collectProjectFiles } from '../fileops.ts';
import type { Compiler } from '../store.ts';
import { COMPILERS, createProject, listFiles } from '../store.ts';
import { TEMPLATES } from '../templates.ts';
import { HttpError, isEditableText, normalizeNewlines, normalizePath, requireString } from '../util.ts';

export const projectsRouter = express.Router();

projectsRouter.get('/projects', async (req, res) => {
  const user = requireUser(req);
  const projects = await db.query(
    `SELECT p.id, p.name, p.created_at, p.updated_at, m.role,
            (SELECT u.name FROM project_members x JOIN users u ON u.id = x.user_id
             WHERE x.project_id = p.id AND x.role = 'owner' ORDER BY x.created_at LIMIT 1) AS owner_name,
            (SELECT count(*)::int FROM project_members x WHERE x.project_id = p.id AND x.role = 'owner') AS owners,
            (SELECT count(*)::int FROM proposals x WHERE x.project_id = p.id AND x.status = 'pending') AS pending_changes,
            (SELECT count(*)::int FROM project_members x WHERE x.project_id = p.id) AS people
     FROM projects p
     JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
     ORDER BY p.updated_at DESC`,
    [user.id],
  );
  res.json({ projects, templates: Object.entries(TEMPLATES).map(([id, template]) => ({ id, label: template.label })) });
});

projectsRouter.post('/projects', async (req, res) => {
  const user = requireUser(req);
  const name = requireString(req.body?.name, 'Project name', { max: 120 });
  const template = TEMPLATES[String(req.body?.template ?? 'article')] ?? TEMPLATES.article;
  const project = await createProject(user.id, name, template.files(name, user.name));
  res.status(201).json({ project });
});

/** Imports a .zip (e.g. an Overleaf "Download source" archive) as a new project. */
projectsRouter.post('/projects/import', express.raw({ type: () => true, limit: config.maxUploadBytes }), async (req, res) => {
  const user = requireUser(req);
  const name = requireString(req.query.name, 'Project name', { max: 120 });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, 'Upload a .zip file');
  let budget = 200 * 1024 * 1024;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(req.body), {
      filter: (entry) => {
        budget -= entry.originalSize;
        if (budget < 0) throw new HttpError(413, 'The archive is too large once extracted');
        return !entry.name.endsWith('/') && !entry.name.startsWith('__MACOSX/');
      },
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'That file is not a valid .zip archive');
  }
  let paths = Object.keys(entries);
  // Strip a single top-level folder that wraps everything.
  const top = paths[0]?.split('/')[0];
  if (top && paths.every((entry) => entry.startsWith(`${top}/`))) paths = paths.map((entry) => entry.slice(top.length + 1));
  const files: { path: string; content: string | Buffer }[] = [];
  Object.values(entries).forEach((data, index) => {
    let path: string;
    try {
      path = normalizePath(paths[index]);
    } catch {
      return; // hidden files, latexmkrc, odd names
    }
    const buffer = Buffer.from(data);
    files.push({ path, content: isEditableText(path, buffer) ? normalizeNewlines(buffer.toString('utf8')) : buffer });
  });
  if (!files.length) throw new HttpError(400, 'The archive has no usable files');
  const texts = files.filter((file): file is { path: string; content: string } => typeof file.content === 'string');
  const roots = texts.filter((file) => file.path.endsWith('.tex') && /\\documentclass/.test(file.content));
  const main = roots.find((file) => file.path === 'main.tex') ?? roots.find((file) => !file.path.includes('/')) ?? roots[0];
  const compiler: Compiler = texts.some((file) => /\\usepackage(\[[^\]]*\])?\{fontspec\}/.test(file.content)) ? 'xelatex' : 'pdflatex';
  const project = await createProject(user.id, name, files, { mainFile: main?.path ?? 'main.tex', compiler });
  res.status(201).json({ project });
});

projectsRouter.get('/projects/:projectId', async (req, res) => {
  const user = requireUser(req);
  const { project, role } = await requireProject(req.params.projectId, user, 'viewer');
  res.json({ project, role, files: await listFiles(project.id), build: latestBuild(project.id), compilers: COMPILERS });
});

projectsRouter.patch('/projects/:projectId', async (req, res) => {
  const user = requireUser(req);
  const body = req.body ?? {};
  const ownerOnly = body.name !== undefined || body.ai_edit_mode !== undefined;
  const { project } = await requireProject(req.params.projectId, user, ownerOnly ? 'owner' : 'editor');
  const changes: Record<string, string> = {};
  if (body.name !== undefined) changes.name = requireString(body.name, 'Project name', { max: 120 });
  if (body.main_file !== undefined) changes.main_file = normalizePath(body.main_file);
  if (body.compiler !== undefined) {
    if (!COMPILERS.includes(body.compiler)) throw new HttpError(400, 'Unknown compiler');
    changes.compiler = body.compiler;
  }
  if (body.ai_edit_mode !== undefined) {
    if (body.ai_edit_mode !== 'review' && body.ai_edit_mode !== 'direct') throw new HttpError(400, 'Unknown AI edit mode');
    changes.ai_edit_mode = body.ai_edit_mode;
  }
  const keys = Object.keys(changes);
  if (keys.length) {
    await db.query(`UPDATE projects SET ${keys.map((key, i) => `${key} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [
      project.id,
      ...Object.values(changes),
    ]);
    publish(project.id, 'project');
  }
  res.json({ project: { ...project, ...changes } });
});

projectsRouter.delete('/projects/:projectId', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'owner');
  const files = await listFiles(project.id);
  await db.query('DELETE FROM projects WHERE id = $1', [project.id]);
  for (const file of files) closeFileConnections(file.id);
  await forgetBuilds(project.id);
  publish(project.id, 'access', { removed: true });
  res.json({ ok: true });
});

projectsRouter.get('/projects/:projectId/events', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  const unsubscribe = subscribe(project.id, user.id, res);
  req.on('close', unsubscribe);
});

projectsRouter.get('/projects/:projectId/download', async (req, res) => {
  const user = requireUser(req);
  const { project } = await requireProject(req.params.projectId, user, 'viewer');
  const files = await collectProjectFiles(project.id);
  const archive = zipSync(Object.fromEntries(files.map((file) => [file.path, new Uint8Array(file.data)])));
  const filename = `${project.name.replace(/[^\w.-]+/g, '_') || 'project'}.zip`;
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${filename}"` });
  res.send(Buffer.from(archive));
});
