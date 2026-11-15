import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../src/db.ts';
import { ApiClient, connectMcp, share, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let projectId: string;
let mcp: Awaited<ReturnType<typeof connectMcp>>;

type Summary = { id: string; path: string; status: string; revocable: boolean };

const files = async () => (await owner.get(`/api/projects/${projectId}`)).data.files as { id: string; path: string }[];
const liveText = async (path: string) => {
  const file = (await files()).find((item) => item.path === path);
  return file ? String((await owner.get(`/api/projects/${projectId}/files/${file.id}/raw`)).data) : null;
};
const upload = (path: string, text: string) => owner.request('PUT', `/api/projects/${projectId}/upload?path=${path}`, new TextEncoder().encode(text));
const proposals = async () => (await owner.get(`/api/projects/${projectId}/proposals?history=1`)).data as { pending: Summary[]; history: Summary[] };
const act = (id: string, action: 'accept' | 'reject' | 'revoke' | 'reopen', body: Record<string, unknown> = {}) =>
  owner.post(`/api/projects/${projectId}/proposals/${id}/${action}`, body);

/** Makes a suggestion through MCP and returns its id. */
async function suggest(tool: string, args: Record<string, unknown>): Promise<string> {
  const result = await mcp.call(tool, { project: projectId, ...args });
  expect(result.isError).toBe(false);
  return result.text.match(/change id (\S+)\)/)![1];
}

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia');
  projectId = (await owner.post('/api/projects', { name: 'Paper', template: 'article' })).data.project.id;
  mcp = await connectMcp(server.base, (await owner.post('/api/tokens', { name: 'Claude Code' })).data.token);
});

afterAll(async () => {
  await mcp.client.close();
  await server.close();
});

describe('suggesting from the browser', () => {
  it('records an editor’s edits as a suggestion, merged with edits made meanwhile and apart from Claude’s', async () => {
    await upload('notes.tex', 'one\ntwo\nthree\n');
    const fileId = (await files()).find((file) => file.path === 'notes.tex')!.id;
    const url = `/api/projects/${projectId}/files/${fileId}/suggestion`;
    const { text: base } = (await owner.get(url)).data;
    expect(base).toBe('one\ntwo\nthree\n');
    // Someone else changes the live file while the suggestion is being written.
    await upload('notes.tex', 'one\ntwo\nthree\nfour\n');
    const sent = await owner.post(url, { base, content: 'ONE\ntwo\nthree\n' });
    expect(sent.status).toBe(201);
    expect(sent.data.proposal).toMatchObject({ path: 'notes.tex', status: 'pending', client_label: null, author_name: 'Olivia' });
    expect(await liveText('notes.tex')).toBe('one\ntwo\nthree\nfour\n');
    // Suggesting again starts from the pending suggestion, and further edits join it.
    expect((await owner.get(url)).data).toEqual({ text: 'ONE\ntwo\nthree\nfour\n', proposalId: sent.data.proposal.id });
    // Claude's suggestion for the same file stays separate.
    expect(await suggest('edit_file', { path: 'notes.tex', old_string: 'three', new_string: 'THREE' })).not.toBe(sent.data.proposal.id);
    expect((await act(sent.data.proposal.id, 'accept')).status).toBe(200);
    expect(await liveText('notes.tex')).toBe('ONE\ntwo\nthree\nfour\n');
  });

  it('is only for people who can edit', async () => {
    const viewer = new ApiClient(server.base);
    await viewer.signup('reader@example.com', 'Rae');
    await share(owner, viewer, projectId, 'reader@example.com', 'viewer');
    const fileId = (await files()).find((file) => file.path === 'main.tex')!.id;
    const url = `/api/projects/${projectId}/files/${fileId}/suggestion`;
    expect((await viewer.get(url)).status).toBe(403);
    expect((await viewer.post(url, { base: 'a', content: 'b' })).status).toBe(403);
  });
});

describe('revoking and reopening suggestions', () => {
  let introId: string;

  it('revokes an accepted change and keeps edits made since elsewhere in the file', async () => {
    introId = await suggest('edit_file', { path: 'main.tex', old_string: 'Write your introduction here.', new_string: 'An introduction by Claude.' });
    await act(introId, 'accept');
    await upload('main.tex', (await liveText('main.tex'))!.replace('A short summary of the document.', 'An abstract edited later.'));

    const revoked = await act(introId, 'revoke');
    expect(revoked.status).toBe(200);
    expect(revoked.data.proposal).toMatchObject({ status: 'revoked', revocable: false });
    const text = (await liveText('main.tex'))!;
    expect(text).toContain('Write your introduction here.');
    expect(text).not.toContain('An introduction by Claude.');
    expect(text).toContain('An abstract edited later.');
    expect((await mcp.call('get_review_status', { change_id: introId })).text).toContain('REVOKED by Olivia');
    expect((await act(introId, 'revoke')).status).toBe(409);
  });

  it('reopens a revoked change so it can be accepted again', async () => {
    const reopened = await act(introId, 'reopen');
    expect(reopened.data.proposal.status).toBe('pending');
    expect((await proposals()).pending.map((item) => item.id)).toContain(introId);
    expect((await mcp.call('get_review_status', { change_id: introId })).text).toContain('PENDING');
    await act(introId, 'accept');
    expect(await liveText('main.tex')).toContain('An introduction by Claude.');
    expect((await proposals()).history.find((item) => item.id === introId)).toMatchObject({ status: 'accepted', revocable: true });
  });

  it('lets a rejected change be accepted later', async () => {
    const id = await suggest('edit_file', { path: 'main.tex', old_string: 'Summarise your findings.', new_string: 'We summarise our findings.' });
    await act(id, 'reject', { note: 'Not now' });
    expect(await liveText('main.tex')).not.toContain('We summarise our findings.');
    expect((await act(id, 'reopen')).data.proposal.status).toBe('pending');
    await act(id, 'accept');
    expect(await liveText('main.tex')).toContain('We summarise our findings.');
  });

  it('refuses to revoke a change whose text was edited since', async () => {
    const id = await suggest('edit_file', { path: 'main.tex', old_string: '\\section{Method}', new_string: '\\section{Methods}' });
    await act(id, 'accept');
    await upload('main.tex', (await liveText('main.tex'))!.replace('\\section{Methods}', '\\section{Methodology}'));
    const attempt = await act(id, 'revoke');
    expect(attempt.status).toBe(409);
    expect(attempt.data.error).toContain('cannot be undone automatically');
    expect(await liveText('main.tex')).toContain('\\section{Methodology}');
    expect((await proposals()).history.find((item) => item.id === id)?.status).toBe('accepted');
  });

  it('refuses to reopen while the author has a newer suggestion for the file', async () => {
    const older = await suggest('edit_file', { path: 'main.tex', old_string: 'An introduction by Claude.', new_string: 'Version one.' });
    await act(older, 'reject');
    await suggest('edit_file', { path: 'main.tex', old_string: 'An introduction by Claude.', new_string: 'Version two.' });
    const attempt = await act(older, 'reopen');
    expect(attempt.status).toBe(409);
    expect(attempt.data.error).toContain('newer suggestion');
    await mcp.call('discard_change', { project: projectId, path: 'main.tex' });
  });

  it('revokes a created file by deleting it, and a deletion by restoring the file', async () => {
    const created = await suggest('write_file', { path: 'appendix.tex', content: 'Appendix\n' });
    await act(created, 'accept');
    expect(await liveText('appendix.tex')).toBe('Appendix\n');
    await act(created, 'revoke');
    expect(await liveText('appendix.tex')).toBeNull();

    const bib = (await liveText('references.bib'))!;
    const deleted = await suggest('delete_file', { path: 'references.bib' });
    await act(deleted, 'accept');
    expect(await liveText('references.bib')).toBeNull();
    await act(deleted, 'revoke');
    expect(await liveText('references.bib')).toBe(bib);
  });

  it('revokes changes accepted before Galley recorded what it applied, unless the reviewer modified them', async () => {
    const forgetApplied = (id: string, modified: boolean) =>
      db.query('UPDATE proposals SET applied_before = NULL, applied_after = NULL, modified = $2 WHERE id = $1', [id, modified]);
    const older = await suggest('edit_file', { path: 'main.tex', old_string: '\\maketitle', new_string: '\\maketitle\n\\thispagestyle{empty}' });
    await act(older, 'accept');
    await forgetApplied(older, false);
    expect((await proposals()).history.find((item) => item.id === older)?.revocable).toBe(true);
    expect((await act(older, 'revoke')).status).toBe(200);
    expect(await liveText('main.tex')).not.toContain('\\thispagestyle{empty}');

    const modified = await suggest('edit_file', { path: 'main.tex', old_string: '\\maketitle', new_string: '\\maketitle\n\\vspace{1em}' });
    await act(modified, 'accept');
    await forgetApplied(modified, true);
    expect((await proposals()).history.find((item) => item.id === modified)?.revocable).toBe(false);
    expect((await act(modified, 'revoke')).status).toBe(409);
  });

  it('only lets editors revoke or reopen', async () => {
    const viewer = new ApiClient(server.base);
    await viewer.signup('viewer@example.com', 'Vic');
    await share(owner, viewer, projectId, 'viewer@example.com', 'viewer');
    expect((await viewer.post(`/api/projects/${projectId}/proposals/${introId}/revoke`)).status).toBe(403);
    expect((await viewer.post(`/api/projects/${projectId}/proposals/${introId}/reopen`)).status).toBe(403);
  });
});
