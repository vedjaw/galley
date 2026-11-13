import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, connectMcp, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let projectId: string;
let mcp: Awaited<ReturnType<typeof connectMcp>>;

const liveText = async (path: string) => (await mcp.call('read_file', { project: projectId, path, version: 'live' })).text;
const pending = async () => (await owner.get(`/api/projects/${projectId}/proposals`)).data.pending as { id: string; path: string; kind: string }[];

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia');
  projectId = (await owner.post('/api/projects', { name: 'Thesis', template: 'article' })).data.project.id;
  const token = (await owner.post('/api/tokens', { name: 'Claude Code' })).data.token;
  mcp = await connectMcp(server.base, token);
});

afterAll(async () => {
  await mcp.client.close();
  await server.close();
});

describe('MCP endpoint', () => {
  it('rejects requests without a valid token', async () => {
    const response = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer glly_nope' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
  });

  it('lists tools and projects', async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_projects', 'read_file', 'edit_file', 'write_file', 'delete_file', 'compile', 'get_review_status', 'search']),
    );
    const projects = await mcp.call('list_projects');
    expect(projects.text).toContain(`"Thesis" (id: ${projectId})`);
    expect(projects.text).toContain('held for review');
  });

  it('reads files with line numbers, also by project name', async () => {
    const result = await mcp.call('read_file', { project: 'thesis', path: 'main.tex', offset: 1, limit: 2 });
    expect(result.text).toMatch(/^main\.tex: lines 1-2 of \d+\.\n {5}1\t\\documentclass\[11pt\]\{article\}\n {5}2\t/);
  });

  it('holds edits for review and composes follow-up edits', async () => {
    const first = await mcp.call('edit_file', {
      project: projectId,
      path: 'main.tex',
      old_string: 'Write your introduction here.',
      new_string: 'This thesis studies $x^2$ and $$e^{i\\pi}$$.',
      summary: 'Draft the introduction',
    });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('NOT applied yet');
    expect(first.text).toContain('+This thesis studies $x^2$');
    // The second edit only matches text introduced by the first one.
    const second = await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: 'This thesis studies', new_string: 'This thesis investigates' });
    expect(second.isError).toBe(false);

    expect(await liveText('main.tex')).toContain('Write your introduction here.');
    expect((await mcp.call('read_file', { project: projectId, path: 'main.tex' })).text).toContain('This thesis investigates $x^2$ and $$e^{i\\pi}$$.');
    const queue = await pending();
    expect(queue).toHaveLength(1);

    const review = await owner.get(`/api/projects/${projectId}/proposals/${queue[0].id}`);
    expect(review.data.conflict).toBe(false);
    expect(review.data.proposed).toContain('This thesis investigates');

    const accepted = await owner.post(`/api/projects/${projectId}/proposals/${queue[0].id}/accept`);
    expect(accepted.data.proposal.status).toBe('accepted');
    expect(await liveText('main.tex')).toContain('This thesis investigates $x^2$ and $$e^{i\\pi}$$.');
    expect((await mcp.call('get_review_status', { project: projectId })).text).toContain('ACCEPTED by Olivia');
  });

  it('merges a suggestion with edits collaborators made meanwhile', async () => {
    await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: 'Summarise your findings.', new_string: 'We summarise our findings.' });
    const [proposal] = await pending();
    // A collaborator rewrites another part of the file while the suggestion waits.
    const live = (await mcp.call('read_file', { project: projectId, path: 'main.tex', version: 'live', limit: 5000 })).text;
    const plain = live.split('\n').slice(1).map((line) => line.slice(line.indexOf('\t') + 1)).join('\n');
    await owner.request('PUT', `/api/projects/${projectId}/upload?path=main.tex`, new TextEncoder().encode(plain.replace('A short summary of the document.', 'An edited abstract.')));

    await owner.post(`/api/projects/${projectId}/proposals/${proposal.id}/accept`);
    const merged = await liveText('main.tex');
    expect(merged).toContain('An edited abstract.');
    expect(merged).toContain('We summarise our findings.');
  });

  it('lets reviewers pick hunks and reports partial acceptance', async () => {
    await mcp.call('write_file', { project: projectId, path: 'notes.tex', content: 'alpha\nbeta\ngamma\n', summary: 'Add notes' });
    let [proposal] = await pending();
    expect(proposal.kind).toBe('create');
    await owner.post(`/api/projects/${projectId}/proposals/${proposal.id}/accept`);

    await mcp.call('write_file', { project: projectId, path: 'notes.tex', content: 'ALPHA\nbeta\nGAMMA\n' });
    [proposal] = await pending();
    const review = (await owner.get(`/api/projects/${projectId}/proposals/${proposal.id}`)).data;
    // The reviewer keeps the first hunk and rejects the second.
    await owner.post(`/api/projects/${projectId}/proposals/${proposal.id}/accept`, { content: 'ALPHA\nbeta\ngamma\n', reviewedAgainst: review.current });
    expect(await liveText('notes.tex')).toMatch(/ALPHA\n.*beta\n.*gamma/);
    expect((await mcp.call('get_review_status', { change_id: proposal.id })).text).toContain('ACCEPTED WITH CHANGES');
  });

  it('reports rejections with the reviewer note, and waits for decisions', async () => {
    await mcp.call('delete_file', { project: projectId, path: 'notes.tex', summary: 'Remove scratch notes' });
    const [proposal] = await pending();
    expect(proposal.kind).toBe('delete');
    setTimeout(() => void owner.post(`/api/projects/${projectId}/proposals/${proposal.id}/reject`, { note: 'Keep these notes' }), 300);
    const started = Date.now();
    const status = await mcp.call('get_review_status', { change_id: proposal.id, wait_seconds: 20 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(status.text).toContain('REJECTED by Olivia');
    expect(status.text).toContain('Keep these notes');
    expect(await liveText('notes.tex')).toContain('ALPHA');
  });

  it('gives actionable errors for bad edits', async () => {
    const missing = await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: 'no such text', new_string: 'x' });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain('was not found');
    const ambiguous = await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: '\\usepackage', new_string: '\\usepackage' + '' });
    expect(ambiguous.isError).toBe(true);
    const ambiguous2 = await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: '\\section', new_string: '\\section*' });
    expect(ambiguous2.text).toContain('matches 3 places');
  });

  it('compiles with pending changes in a private build and reports errors', async () => {
    await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: '\\section{Method}', new_string: '\\section{Method}\n\\brokenmacro' });
    const preview = await mcp.call('compile', { project: projectId });
    expect(preview.text).toContain('private test build');
    expect(preview.text).toMatch(/main\.tex:\d+: Undefined control sequence/);
    const live = await mcp.call('compile', { project: projectId, include_pending: false });
    expect(live.text).toContain('Compiled successfully');
    await mcp.call('discard_change', { project: projectId, path: 'main.tex' });
    expect(await pending()).toHaveLength(0);
  }, 180_000);

  it('applies edits immediately when the owner turns off review', async () => {
    await owner.patch(`/api/projects/${projectId}`, { ai_edit_mode: 'direct' });
    const result = await mcp.call('edit_file', { project: projectId, path: 'main.tex', old_string: 'Method}', new_string: 'Methods}' });
    expect(result.text).toContain('Applied to main.tex');
    expect(await liveText('main.tex')).toContain('\\section{Methods}');
    expect(await pending()).toHaveLength(0);
    await owner.patch(`/api/projects/${projectId}`, { ai_edit_mode: 'review' });
  });

  it('blocks writes from viewers', async () => {
    const viewer = new ApiClient(server.base);
    await viewer.signup('viewer@example.com', 'Vic');
    await owner.post(`/api/projects/${projectId}/members`, { email: 'viewer@example.com', role: 'viewer' });
    const token = (await viewer.post('/api/tokens', { name: 'Claude' })).data.token;
    const viewerMcp = await connectMcp(server.base, token);
    expect((await viewerMcp.call('read_file', { project: projectId, path: 'references.bib' })).isError).toBe(false);
    const attempt = await viewerMcp.call('write_file', { project: projectId, path: 'x.tex', content: 'x' });
    expect(attempt).toMatchObject({ isError: true });
    expect(attempt.text).toContain('view-only');
    await viewerMcp.client.close();
  });
});
