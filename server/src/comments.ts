import * as Y from 'yjs';
import type { Role } from './access.ts';
import { canEdit } from './access.ts';
import type { User } from './auth.ts';
import { photoVersion } from './auth.ts';
import { docName, hocuspocus } from './collab.ts';
import { db } from './db.ts';
import { publish } from './events.ts';
import type { Actor } from './proposals.ts';
import type { FileMeta, Project } from './store.ts';
import { textToYState } from './store.ts';
import { HttpError, newId } from './util.ts';

/**
 * Comment threads attach to a passage of a text file. The passage is stored as two Yjs relative positions, so it
 * follows the text while people edit around it. If the passage itself is deleted, the thread stays, marked detached.
 * A general thread has no file or passage: it is about the project as a whole.
 */

interface ThreadRow {
  id: string;
  project_id: string;
  file_id: string | null;
  path: string | null;
  quote: string;
  anchor_start: Uint8Array | null;
  anchor_end: Uint8Array | null;
  created_by: string;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface CommentRow {
  id: string;
  thread_id: string;
  author_id: string;
  client_label: string | null;
  body: string;
  created_at: Date;
}

export interface CommentView {
  id: string;
  author_id: string;
  author_name: string;
  author_photo: string | null;
  client_label: string | null;
  body: string;
  created_at: Date;
}

export interface ThreadView {
  id: string;
  /** The file the thread is on, or null for a general comment on the whole project. */
  file_id: string | null;
  path: string | null;
  /** The passage as it read when the thread started (empty for a general comment). */
  quote: string;
  /** Base64 Yjs relative positions, which editors resolve against their own copy of the document. */
  anchor: { start: string; end: string } | null;
  /** Where the passage is in the shared document now; `detached` once its text was deleted. */
  from: number;
  to: number;
  line: number;
  detached: boolean;
  created_by: string;
  resolved: boolean;
  resolved_by_name: string | null;
  resolved_at: Date | null;
  created_at: Date;
  comments: CommentView[];
}

const MAX_BODY = 10_000;
const MAX_QUOTE = 2_000;

function requireBody(value: unknown): string {
  const body = typeof value === 'string' ? value.trim() : '';
  if (!body) throw new HttpError(400, 'Write a comment first');
  if (body.length > MAX_BODY) throw new HttpError(400, `Comments are limited to ${MAX_BODY.toLocaleString('en')} characters`);
  return body;
}

/** Runs `read` against the file's Yjs document: the open one when someone is editing it, otherwise the stored state. */
async function withDoc<T>(fileId: string, read: (doc: Y.Doc) => T): Promise<T> {
  const open = hocuspocus.documents.get(docName(fileId));
  if (open) return read(open);
  const load = () => db.one<{ ydoc: Uint8Array | null; content: string | null }>('SELECT ydoc, content FROM files WHERE id = $1', [fileId]);
  let row = await load();
  if (!row) throw new HttpError(404, 'File not found');
  if (!row.ydoc) {
    // Anchors refer to Yjs items, so fix the document's state before creating any.
    await db.query('UPDATE files SET ydoc = $2 WHERE id = $1 AND ydoc IS NULL', [fileId, textToYState(row.content ?? '')]);
    row = (await load())!;
  }
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, row.ydoc!);
    return read(doc);
  } finally {
    doc.destroy();
  }
}

/** The occurrence of `quote` to attach to: the one nearest `near`, the `occurrence`-th one, or the only one. */
function findQuote(text: string, quote: string, path: string, options: { near?: number; occurrence?: number }): number {
  if (!quote) throw new HttpError(400, 'Select some text to comment on');
  const positions: number[] = [];
  for (let index = text.indexOf(quote); index !== -1; index = text.indexOf(quote, index + 1)) positions.push(index);
  const { near, occurrence } = options;
  if (near !== undefined) {
    if (!positions.length) throw new HttpError(409, 'The selected text changed before the comment was saved. Select it again.');
    return positions.reduce((best, index) => (Math.abs(index - near) < Math.abs(best - near) ? index : best));
  }
  if (!positions.length) {
    throw new HttpError(
      400,
      `quote was not found in ${path}. It must match the shared document exactly, without read_file line-number prefixes. Comments attach to the live text, not to your pending changes.`,
    );
  }
  if (occurrence !== undefined) {
    if (occurrence > positions.length) throw new HttpError(400, `quote appears only ${positions.length} time${positions.length === 1 ? '' : 's'} in ${path}.`);
    return positions[occurrence - 1];
  }
  if (positions.length > 1) {
    throw new HttpError(400, `quote matches ${positions.length} places in ${path}. Include more surrounding text to make it unique, or pass occurrence.`);
  }
  return positions[0];
}

function locate(doc: Y.Doc, thread: ThreadRow): { from: number; to: number } | null {
  if (!thread.anchor_start || !thread.anchor_end) return null;
  const start = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(thread.anchor_start), doc);
  const end = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(thread.anchor_end), doc);
  return start && end ? { from: start.index, to: Math.max(start.index, end.index) } : null;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = text.indexOf('\n'); index !== -1 && index < offset; index = text.indexOf('\n', index + 1)) line += 1;
  return line;
}

/**
 * Tells open editors to refetch comments. The message is shown to everyone except someone who wrote it in the browser,
 * and names the person, never the assistant or token they used.
 */
function announce(projectId: string, actor: Actor, action: string, threadId: string): void {
  publish(projectId, 'comments', {
    message: `${actor.user.name} ${action}`,
    threadId,
    by: actor.user.id,
    viaMcp: actor.clientLabel !== null,
  });
}

async function insertComment(threadId: string, actor: Actor, body: string): Promise<void> {
  await db.query('INSERT INTO comments (id, thread_id, author_id, client_label, body) VALUES ($1, $2, $3, $4, $5)', [
    newId(),
    threadId,
    actor.user.id,
    actor.clientLabel,
    body,
  ]);
}

async function findThread(projectId: string, threadId: string): Promise<ThreadRow> {
  const thread = await db.one<ThreadRow>(
    'SELECT t.*, f.path FROM comment_threads t LEFT JOIN files f ON f.id = t.file_id WHERE t.id = $1 AND t.project_id = $2',
    [threadId, projectId],
  );
  if (!thread) throw new HttpError(404, 'Comment thread not found');
  return thread;
}

async function threadView(projectId: string, threadId: string): Promise<ThreadView> {
  return (await listThreads(projectId, { threadId }))[0];
}

export async function listThreads(projectId: string, options: { fileId?: string; threadId?: string; includeResolved?: boolean } = {}): Promise<ThreadView[]> {
  const threads = await db.query<ThreadRow>(
    `SELECT t.*, f.path FROM comment_threads t LEFT JOIN files f ON f.id = t.file_id
     WHERE t.project_id = $1 AND ($2::text IS NULL OR t.file_id = $2) AND ($3::text IS NULL OR t.id = $3) AND ($4::boolean OR t.resolved_at IS NULL)`,
    [projectId, options.fileId ?? null, options.threadId ?? null, options.includeResolved ?? true],
  );
  if (!threads.length) return [];
  const comments = await db.query<CommentRow>('SELECT * FROM comments WHERE thread_id = ANY($1) ORDER BY created_at, id', [threads.map((thread) => thread.id)]);
  const userIds = [...new Set([...comments.map((comment) => comment.author_id), ...threads.flatMap((thread) => (thread.resolved_by ? [thread.resolved_by] : []))])];
  const users = userIds.length
    ? await db.query<{ id: string; name: string; avatar_updated_at: Date | null }>('SELECT id, name, avatar_updated_at FROM users WHERE id = ANY($1)', [userIds])
    : [];
  const names = new Map(users.map((user) => [user.id, user.name]));
  const photos = new Map(users.map((user) => [user.id, photoVersion(user.avatar_updated_at)]));

  const places = new Map<string, { from: number; to: number; line: number; detached: boolean }>();
  for (const fileId of new Set(threads.flatMap((thread) => (thread.file_id ? [thread.file_id] : [])))) {
    await withDoc(fileId, (doc) => {
      const text = doc.getText('content').toString();
      for (const thread of threads.filter((item) => item.file_id === fileId)) {
        const range = locate(doc, thread);
        places.set(thread.id, range ? { ...range, line: lineAt(text, range.from), detached: range.from === range.to } : { from: 0, to: 0, line: 1, detached: true });
      }
    });
  }

  const byThread = new Map<string, CommentView[]>();
  for (const comment of comments) {
    const list = byThread.get(comment.thread_id) ?? [];
    list.push({
      id: comment.id,
      author_id: comment.author_id,
      author_name: names.get(comment.author_id) ?? 'Unknown',
      author_photo: photos.get(comment.author_id) ?? null,
      client_label: comment.client_label,
      body: comment.body,
      created_at: comment.created_at,
    });
    byThread.set(comment.thread_id, list);
  }
  return threads
    .map((thread) => ({
      id: thread.id,
      file_id: thread.file_id,
      path: thread.path,
      quote: thread.quote,
      anchor:
        thread.anchor_start && thread.anchor_end
          ? { start: Buffer.from(thread.anchor_start).toString('base64'), end: Buffer.from(thread.anchor_end).toString('base64') }
          : null,
      ...(places.get(thread.id) ?? { from: 0, to: 0, line: 0, detached: false }),
      created_by: thread.created_by,
      resolved: thread.resolved_at !== null,
      resolved_by_name: thread.resolved_by ? (names.get(thread.resolved_by) ?? null) : null,
      resolved_at: thread.resolved_at,
      created_at: thread.created_at,
      comments: byThread.get(thread.id) ?? [],
    }))
    .sort((a, b) => Number(b.file_id === null) - Number(a.file_id === null) || (a.path ?? '').localeCompare(b.path ?? '') || Number(a.detached) - Number(b.detached) || a.from - b.from || +a.created_at - +b.created_at);
}

/**
 * Starts a thread on `quote` in a text file. The browser passes `near` (where the selection was), so the nearest
 * match wins even if the text moved meanwhile; MCP clients pass a unique quote or an `occurrence`. Without a file,
 * the thread is a general comment on the whole project.
 */
export async function createThread(
  project: Project,
  file: FileMeta | null,
  actor: Actor,
  input: { quote: string; body: unknown; near?: number; occurrence?: number },
): Promise<ThreadView> {
  if (!file) {
    const body = requireBody(input.body);
    const id = newId();
    await db.query(`INSERT INTO comment_threads (id, project_id, quote, created_by) VALUES ($1, $2, '', $3)`, [id, project.id, actor.user.id]);
    await insertComment(id, actor, body);
    announce(project.id, actor, 'commented on the project', id);
    return threadView(project.id, id);
  }
  if (file.kind !== 'text') throw new HttpError(400, `${file.path} is a binary file, so it cannot be commented on`);
  const body = requireBody(input.body);
  const anchor = await withDoc(file.id, (doc) => {
    const text = doc.getText('content');
    const from = findQuote(text.toString(), input.quote, file.path, input);
    // The start sticks to the first quoted character and the end to the last, so text typed just outside stays outside.
    return {
      start: Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0))),
      end: Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from + input.quote.length, -1))),
    };
  });
  const id = newId();
  await db.query('INSERT INTO comment_threads (id, project_id, file_id, quote, anchor_start, anchor_end, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    id,
    project.id,
    file.id,
    input.quote.slice(0, MAX_QUOTE),
    anchor.start,
    anchor.end,
    actor.user.id,
  ]);
  await insertComment(id, actor, body);
  announce(project.id, actor, `commented on ${file.path}`, id);
  return threadView(project.id, id);
}

export async function addReply(project: Project, threadId: string, actor: Actor, body: unknown): Promise<ThreadView> {
  const thread = await findThread(project.id, threadId);
  await insertComment(thread.id, actor, requireBody(body));
  // Replying reopens a resolved thread, as in most editors.
  await db.query('UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL, updated_at = now() WHERE id = $1', [thread.id]);
  announce(project.id, actor, `replied to a comment on ${thread.path ?? 'the project'}`, thread.id);
  return threadView(project.id, thread.id);
}

export async function setResolved(project: Project, role: Role, threadId: string, user: User, resolved: boolean): Promise<ThreadView> {
  const thread = await findThread(project.id, threadId);
  if (!canEdit(role) && thread.created_by !== user.id) throw new HttpError(403, 'Only editors and the person who started this thread can resolve it');
  if (resolved) await db.query('UPDATE comment_threads SET resolved_at = now(), resolved_by = $2, updated_at = now() WHERE id = $1', [thread.id, user.id]);
  else await db.query('UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL, updated_at = now() WHERE id = $1', [thread.id]);
  publish(project.id, 'comments', { threadId: thread.id });
  return threadView(project.id, thread.id);
}

export async function deleteThread(project: Project, role: Role, threadId: string, user: User): Promise<void> {
  const thread = await findThread(project.id, threadId);
  if (role !== 'owner' && thread.created_by !== user.id) throw new HttpError(403, 'Only a project owner and the person who started this thread can delete it');
  await db.query('DELETE FROM comment_threads WHERE id = $1', [thread.id]);
  publish(project.id, 'comments', { threadId: thread.id });
}

export async function deleteReply(project: Project, role: Role, threadId: string, commentId: string, user: User): Promise<void> {
  const thread = await findThread(project.id, threadId);
  const comment = await db.one<CommentRow>('SELECT * FROM comments WHERE id = $1 AND thread_id = $2', [commentId, thread.id]);
  if (!comment) throw new HttpError(404, 'Comment not found');
  if (role !== 'owner' && comment.author_id !== user.id) throw new HttpError(403, 'Only a project owner and its author can delete a comment');
  const first = await db.one<{ id: string }>('SELECT id FROM comments WHERE thread_id = $1 ORDER BY created_at, id LIMIT 1', [thread.id]);
  if (first?.id === comment.id) throw new HttpError(400, 'This comment started the thread. Delete the thread instead.');
  await db.query('DELETE FROM comments WHERE id = $1', [comment.id]);
  publish(project.id, 'comments', { threadId: thread.id });
}
