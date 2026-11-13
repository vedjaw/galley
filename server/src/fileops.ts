import { closeFileConnections, loadedText, updateText } from './collab.ts';
import { db } from './db.ts';
import { proposalEvents, publish } from './events.ts';
import type { FileMeta } from './store.ts';
import { getFile, getFileByPath, insertBinaryFile, insertTextFile, replaceBinaryFile, touchProject } from './store.ts';
import { isEditableText, normalizeNewlines, toBuffer } from './util.ts';

export interface ProjectFileData {
  path: string;
  kind: 'text' | 'binary';
  data: Buffer;
}

export async function deleteFile(file: FileMeta, options: { exceptProposalId?: string } = {}): Promise<void> {
  await db.query('DELETE FROM files WHERE id = $1', [file.id]);
  closeFileConnections(file.id);
  const orphaned = await db.query<{ id: string }>(
    `UPDATE proposals SET status = 'rejected', review_note = 'The file was deleted', resolved_at = now(), updated_at = now()
     WHERE file_id = $1 AND status = 'pending' AND id <> $2 RETURNING id`,
    [file.id, options.exceptProposalId ?? ''],
  );
  for (const { id } of orphaned) proposalEvents.emit('resolved', id);
  await touchProject(file.project_id);
  publish(file.project_id, 'files');
  if (orphaned.length) publish(file.project_id, 'proposals');
}

/** Creates or replaces a file from uploaded bytes. Text goes through Yjs so open editors update in place. */
export async function upsertUploadedFile(projectId: string, path: string, data: Buffer): Promise<FileMeta> {
  const asText = isEditableText(path, data);
  const existing = await getFileByPath(projectId, path);
  if (existing && existing.kind === (asText ? 'text' : 'binary')) {
    if (asText) {
      const text = normalizeNewlines(data.toString('utf8'));
      await updateText(existing.id, () => text);
    } else {
      await replaceBinaryFile(existing, data);
    }
    publish(projectId, 'files');
    return (await getFile(existing.id))!;
  }
  if (existing) await deleteFile(existing);
  const file = asText
    ? await insertTextFile(projectId, path, normalizeNewlines(data.toString('utf8')))
    : await insertBinaryFile(projectId, path, data);
  publish(projectId, 'files');
  return file;
}

/** Snapshot of every file in a project, with live (possibly unsaved) text for open documents. */
export async function collectProjectFiles(projectId: string): Promise<ProjectFileData[]> {
  const rows = await db.query<{ id: string; path: string; kind: 'text' | 'binary'; content: string | null; data: Uint8Array | null }>(
    'SELECT id, path, kind, content, data FROM files WHERE project_id = $1 ORDER BY path',
    [projectId],
  );
  return rows.map((row) => ({
    path: row.path,
    kind: row.kind,
    data: row.kind === 'text' ? Buffer.from(loadedText(row.id) ?? row.content ?? '', 'utf8') : (toBuffer(row.data) ?? Buffer.alloc(0)),
  }));
}
