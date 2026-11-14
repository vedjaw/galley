import * as Y from 'yjs';
import { db, isUniqueViolation } from './db.ts';
import { HttpError, newId, toBuffer } from './util.ts';

export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex';
export type AiEditMode = 'review' | 'direct';

export interface Project {
  id: string;
  name: string;
  main_file: string;
  compiler: Compiler;
  ai_edit_mode: AiEditMode;
  created_at: Date;
  updated_at: Date;
}

export interface FileMeta {
  id: string;
  project_id: string;
  path: string;
  kind: 'text' | 'binary';
  size: number;
  updated_at: Date;
}

export const COMPILERS: Compiler[] = ['pdflatex', 'xelatex', 'lualatex'];

const META = 'id, project_id, path, kind, size, updated_at';

export function textToYState(text: string): Buffer {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

export async function listFiles(projectId: string): Promise<FileMeta[]> {
  return db.query<FileMeta>(`SELECT ${META} FROM files WHERE project_id = $1 ORDER BY path`, [projectId]);
}

export async function getFile(fileId: string): Promise<FileMeta | null> {
  return db.one<FileMeta>(`SELECT ${META} FROM files WHERE id = $1`, [fileId]);
}

export async function getFileByPath(projectId: string, path: string): Promise<FileMeta | null> {
  return db.one<FileMeta>(`SELECT ${META} FROM files WHERE project_id = $1 AND path = $2`, [projectId, path]);
}

export async function readBinary(fileId: string): Promise<Buffer | null> {
  const row = await db.one<{ data: Uint8Array | null }>('SELECT data FROM files WHERE id = $1', [fileId]);
  return toBuffer(row?.data);
}

export async function touchProject(projectId: string): Promise<void> {
  await db.query('UPDATE projects SET updated_at = now() WHERE id = $1', [projectId]);
}

/** A path is free when no file has it and it neither shadows nor sits inside an existing file. */
export async function assertPathFree(projectId: string, path: string, ignoreFileId?: string): Promise<void> {
  for (const file of await listFiles(projectId)) {
    if (file.id === ignoreFileId) continue;
    if (file.path === path) throw new HttpError(409, `"${path}" already exists`);
    if (file.path.startsWith(`${path}/`)) throw new HttpError(409, `"${path}" is already a folder`);
    if (path.startsWith(`${file.path}/`)) throw new HttpError(409, `"${file.path}" is a file, so it cannot contain other files`);
  }
}

async function insertFile(projectId: string, path: string, columns: Record<string, unknown>): Promise<FileMeta> {
  await assertPathFree(projectId, path);
  const id = newId();
  const names = ['id', 'project_id', 'path', ...Object.keys(columns)];
  const values = [id, projectId, path, ...Object.values(columns)];
  try {
    await db.query(`INSERT INTO files (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, values);
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, `"${path}" already exists`);
    throw error;
  }
  await touchProject(projectId);
  return (await getFile(id))!;
}

export function insertTextFile(projectId: string, path: string, content: string): Promise<FileMeta> {
  return insertFile(projectId, path, { kind: 'text', content, ydoc: textToYState(content), size: Buffer.byteLength(content) });
}

export function insertBinaryFile(projectId: string, path: string, data: Buffer): Promise<FileMeta> {
  return insertFile(projectId, path, { kind: 'binary', data, size: data.byteLength });
}

export async function replaceBinaryFile(file: FileMeta, data: Buffer): Promise<void> {
  await db.query('UPDATE files SET data = $2, size = $3, updated_at = now() WHERE id = $1', [file.id, data, data.byteLength]);
  await touchProject(file.project_id);
}

export async function renameFile(file: FileMeta, path: string): Promise<void> {
  await assertPathFree(file.project_id, path, file.id);
  await db.query('UPDATE files SET path = $2, updated_at = now() WHERE id = $1', [file.id, path]);
  await db.query(`UPDATE proposals SET path = $2 WHERE file_id = $1 AND status = 'pending'`, [file.id, path]);
  await touchProject(file.project_id);
}

export async function createProject(
  ownerId: string,
  name: string,
  files: { path: string; content: string | Buffer }[],
  settings: { mainFile?: string; compiler?: Compiler } = {},
): Promise<Project> {
  const id = newId();
  await db.query('INSERT INTO projects (id, name, main_file, compiler) VALUES ($1, $2, $3, $4)', [
    id,
    name,
    settings.mainFile ?? 'main.tex',
    settings.compiler ?? 'pdflatex',
  ]);
  await db.query(`INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, ownerId]);
  for (const file of files) {
    if (typeof file.content === 'string') await insertTextFile(id, file.path, file.content);
    else await insertBinaryFile(id, file.path, file.content);
  }
  return (await db.one<Project>('SELECT * FROM projects WHERE id = $1', [id]))!;
}
