import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { ApiClient, connectMcp, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let viewer: ApiClient;
let projectId: string;
let fileId: string;
let viewerId: string;

/** Opens the collaboration socket the way a browser does, authenticated by the session cookie. */
async function openDocument(client: ApiClient) {
  const cookie = client.cookie;
  class CookieSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const document = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url: `${server.base.replace('http', 'ws')}/collab`, WebSocketPolyfill: CookieSocket });
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: `file:${fileId}`, document, token: 'session' });
  const close = () => {
    provider.destroy();
    socket.destroy();
  };
  const synced = new Promise<void>((resolve, reject) => {
    provider.on('synced', () => resolve());
    provider.on('authenticationFailed', () => reject(new Error('authentication failed')));
  });
  provider.attach();
  try {
    await synced;
  } catch (error) {
    close();
    throw error;
  }
  return { text: document.getText('content'), close };
}

const liveText = async (token: string) => {
  const mcp = await connectMcp(server.base, token);
  const { text } = await mcp.call('read_file', { project: projectId, path: 'main.tex', version: 'live' });
  await mcp.client.close();
  return text;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  viewer = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia');
  viewerId = (await viewer.signup('viewer@example.com', 'Vic')).id;
  projectId = (await owner.post('/api/projects', { name: 'Live', template: 'blank' })).data.project.id;
  fileId = (await owner.get(`/api/projects/${projectId}`)).data.files[0].id;
  await owner.post(`/api/projects/${projectId}/members`, { email: 'viewer@example.com', role: 'viewer' });
});

afterAll(async () => {
  await server.close();
});

describe('collaboration socket', () => {
  it('syncs edits live and enforces read-only access on the server', async () => {
    const token = (await owner.post('/api/tokens', { name: 'probe' })).data.token;
    const ownerDoc = await openDocument(owner);
    const viewerDoc = await openDocument(viewer);
    try {
      ownerDoc.text.insert(0, '% owner edit\n');
      await settle();
      expect(viewerDoc.text.toString()).toContain('% owner edit');

      // A misbehaving client that ignores the read-only UI still cannot change the document.
      viewerDoc.text.insert(0, '% viewer edit\n');
      await settle();
      expect(await liveText(token)).not.toContain('% viewer edit');
      expect(ownerDoc.text.toString()).not.toContain('% viewer edit');
    } finally {
      ownerDoc.close();
      viewerDoc.close();
    }
  });

  it('applies role changes to connections that are already open', async () => {
    await owner.patch(`/api/projects/${projectId}/members/${viewerId}`, { role: 'editor' });
    const ownerDoc = await openDocument(owner);
    const memberDoc = await openDocument(viewer);
    try {
      memberDoc.text.insert(0, '% while editor\n');
      await settle();
      expect(ownerDoc.text.toString()).toContain('% while editor');

      await owner.patch(`/api/projects/${projectId}/members/${viewerId}`, { role: 'viewer' });
      memberDoc.text.insert(0, '% after demotion\n');
      await settle();
      expect(ownerDoc.text.toString()).not.toContain('% after demotion');
    } finally {
      ownerDoc.close();
      memberDoc.close();
    }
  });

  it('refuses connections from people without access', async () => {
    const stranger = new ApiClient(server.base);
    await stranger.signup('stranger@example.com', 'Sam');
    await expect(openDocument(stranger)).rejects.toThrow('authentication failed');
  });
});
