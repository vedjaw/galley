import type http from 'node:http';
import { Hocuspocus } from '@hocuspocus/server';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { getProjectAccess } from './access.ts';
import type { Role } from './access.ts';
import { userFromCookieHeader } from './auth.ts';
import { db } from './db.ts';
import { getFile } from './store.ts';
import { applyTextChange } from './textops.ts';

/**
 * Every text file is a Yjs document named `file:<id>`. Browsers edit it over a WebSocket, and server-side
 * changes (accepted AI proposals, uploads) go through a direct connection, so everyone sees them live.
 */
interface ConnectionContext {
  user?: { id: string; name: string };
  projectId?: string;
  system?: boolean;
}

export const docName = (fileId: string) => `file:${fileId}`;
const fileIdOf = (documentName: string) => (documentName.startsWith('file:') ? documentName.slice(5) : null);

export const hocuspocus = new Hocuspocus<ConnectionContext>({
  quiet: true,
  debounce: 1000,
  maxDebounce: 5000,

  async onAuthenticate({ documentName, requestHeaders, connectionConfig }) {
    const user = await userFromCookieHeader(requestHeaders.get('cookie'));
    if (!user) throw new Error('Not signed in');
    const fileId = fileIdOf(documentName);
    const file = fileId ? await getFile(fileId) : null;
    if (!file || file.kind !== 'text') throw new Error('File not found');
    const access = await getProjectAccess(file.project_id, user.id);
    if (!access) throw new Error('No access to this project');
    connectionConfig.readOnly = access.role === 'viewer';
    return { user: { id: user.id, name: user.name }, projectId: file.project_id };
  },

  // Presence (cursor labels) comes from clients; pin the name to the authenticated account so nobody can pose as someone else.
  async beforeHandleAwareness({ states, context }) {
    const user = context?.user;
    if (!user) return;
    for (const state of states.values()) {
      if (state.user) state.user = { ...state.user, id: user.id, name: user.name };
    }
  },

  async onLoadDocument({ document, documentName }) {
    const fileId = fileIdOf(documentName);
    if (!fileId) return;
    const row = await db.one<{ ydoc: Uint8Array | null; content: string | null }>('SELECT ydoc, content FROM files WHERE id = $1', [fileId]);
    if (row?.ydoc) Y.applyUpdate(document, row.ydoc);
    else if (row?.content) document.getText('content').insert(0, row.content);
  },

  async onStoreDocument({ document, documentName }) {
    const fileId = fileIdOf(documentName);
    if (!fileId) return;
    const content = document.getText('content').toString();
    await db.query('UPDATE files SET ydoc = $2, content = $3, size = $4, updated_at = now() WHERE id = $1', [
      fileId,
      Buffer.from(Y.encodeStateAsUpdate(document)),
      content,
      Buffer.byteLength(content),
    ]);
    await db.query('UPDATE projects SET updated_at = now() WHERE id = (SELECT project_id FROM files WHERE id = $1)', [fileId]);
  },
});

/** Text of a file that is open in memory (it may hold edits not yet persisted), or null. */
export function loadedText(fileId: string): string | null {
  return hocuspocus.documents.get(docName(fileId))?.getText('content').toString() ?? null;
}

/** Current text of a file, including edits not yet persisted. */
export async function readText(fileId: string): Promise<string> {
  const loaded = loadedText(fileId);
  if (loaded !== null) return loaded;
  const row = await db.one<{ content: string | null }>('SELECT content FROM files WHERE id = $1', [fileId]);
  return row?.content ?? '';
}

/**
 * Atomically transforms a file's live text. `transform` sees the text as it is at that instant
 * (including collaborators' unsaved keystrokes) and may throw to abort without changing anything.
 */
export async function updateText(fileId: string, transform: (current: string) => string): Promise<{ before: string; after: string }> {
  const connection = await hocuspocus.openDirectConnection(docName(fileId), { system: true });
  let result: { before: string; after: string } | undefined;
  let failure: unknown;
  try {
    await connection.transact((document) => {
      const ytext = document.getText('content');
      const before = ytext.toString();
      try {
        const after = transform(before);
        applyTextChange(ytext, before, after);
        result = { before, after };
      } catch (error) {
        failure = error;
      }
    });
  } finally {
    await connection.disconnect();
  }
  if (failure !== undefined) throw failure;
  return result!;
}

export function closeFileConnections(fileId: string): void {
  hocuspocus.closeConnections(docName(fileId));
}

/** Applies a membership change to open editors: flips read-only, or disconnects a removed member. */
export function applyAccessChange(projectId: string, userId: string, role: Role | null): void {
  for (const document of hocuspocus.documents.values()) {
    for (const connection of document.getConnections()) {
      const context = connection.context as ConnectionContext | undefined;
      if (context?.projectId !== projectId || context.user?.id !== userId) continue;
      if (role) connection.readOnly = role === 'viewer';
      else connection.close({ code: 4403, reason: 'Access revoked' });
    }
  }
}

/** Serves Yjs documents on /collab. The returned function stops accepting sockets and closes open ones. */
export function attachCollab(server: http.Server, options: { rejectOtherUpgrades: boolean }): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  let accepting = true;
  server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (pathname !== '/collab' || !accepting) {
      if (options.rejectOtherUpgrades || !accepting) socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
        else if (value !== undefined) headers.set(key, value);
      }
      const client = hocuspocus.handleConnection(
        ws as unknown as Parameters<typeof hocuspocus.handleConnection>[0],
        new Request(`http://localhost${request.url}`, { headers }),
      );
      ws.on('message', (data: Buffer) => client.handleMessage(new Uint8Array(data)));
      ws.on('pong', () => client.touch());
      ws.on('close', (code, reason) => client.handleClose({ code, reason: reason.toString() }));
      ws.on('error', (error) => console.warn('[collab] websocket error:', error.message));
    });
  });
  return () => {
    accepting = false;
    hocuspocus.closeConnections();
    for (const client of wss.clients) client.terminate();
  };
}
