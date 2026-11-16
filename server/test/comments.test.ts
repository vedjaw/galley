import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, connectMcp, share, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let viewer: ApiClient;
let projectId: string;
let mainId: string;

interface Thread {
  id: string;
  path: string;
  quote: string;
  from: number;
  to: number;
  line: number;
  detached: boolean;
  resolved: boolean;
  comments: { id: string; body: string; author_name: string; client_label: string | null }[];
}

const mainText = async () => String((await owner.get(`/api/projects/${projectId}/files/${mainId}/raw`)).data);
const upload = (text: string) => owner.request('PUT', `/api/projects/${projectId}/upload?path=main.tex`, new TextEncoder().encode(text));
const threads = async (client = owner) => (await client.get(`/api/projects/${projectId}/comments`)).data.threads as Thread[];
const thread = async (id: string) => (await threads()).find((item) => item.id === id)!;
const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

async function comment(client: ApiClient, quote: string, body: string) {
  const text = await mainText();
  return client.post(`/api/projects/${projectId}/comments`, { fileId: mainId, from: text.indexOf(quote), quote, body });
}

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia');
  projectId = (await owner.post('/api/projects', { name: 'Paper', template: 'article' })).data.project.id;
  mainId = (await owner.get(`/api/projects/${projectId}`)).data.files.find((file: { path: string }) => file.path === 'main.tex').id;
  viewer = new ApiClient(server.base);
  await viewer.signup('viewer@example.com', 'Vic');
  await share(owner, viewer, projectId, 'viewer@example.com', 'viewer');
});

afterAll(() => server.close());

describe('comments', () => {
  it('anchors a comment to the selected text and follows edits around it', async () => {
    const quote = 'Write your introduction here.';
    const created = await comment(owner, quote, 'Too vague');
    expect(created.status).toBe(201);
    const text = await mainText();
    expect(created.data.thread).toMatchObject({ path: 'main.tex', quote, line: lineOf(text, text.indexOf(quote)), detached: false, resolved: false });
    expect(created.data.thread.comments).toMatchObject([{ body: 'Too vague', author_name: 'Olivia' }]);

    // Someone adds lines above and edits the text right before and after the passage.
    await upload(`% one\n% two\n% three\n${text.replace(quote, `Lead-in. ${quote} Follow-up.`)}`);
    const moved = await thread(created.data.thread.id);
    const now = await mainText();
    expect(moved.line).toBe(created.data.thread.line + 3);
    expect(now.slice(moved.from, moved.to)).toBe(quote);

    await upload(now.replace(quote, ''));
    expect((await thread(moved.id)).detached).toBe(true);
  });

  it('lets viewers comment, but only editors or the thread author resolve it', async () => {
    const mine = (await comment(owner, '\\section{Method}', 'Add a figure')).data.thread;
    const theirs = await comment(viewer, '\\section{Introduction}', 'Cite the baseline');
    expect(theirs.status).toBe(201);

    expect((await viewer.post(`/api/projects/${projectId}/comments/${mine.id}/resolve`, { resolved: true })).status).toBe(403);
    expect((await viewer.post(`/api/projects/${projectId}/comments/${theirs.data.thread.id}/resolve`, { resolved: true })).data.thread.resolved).toBe(true);
    expect((await owner.post(`/api/projects/${projectId}/comments/${mine.id}/resolve`, { resolved: true })).data.thread.resolved).toBe(true);

    // A reply reopens a resolved thread.
    const reply = await viewer.post(`/api/projects/${projectId}/comments/${mine.id}/replies`, { body: 'Which figure?' });
    expect(reply.status).toBe(201);
    expect(reply.data.thread).toMatchObject({ resolved: false });
    expect(reply.data.thread.comments.map((item: { body: string }) => item.body)).toEqual(['Add a figure', 'Which figure?']);
  });

  it('limits deleting to the author and the owner', async () => {
    const started = (await comment(viewer, '\\section{Conclusion}', 'Shorten this')).data.thread;
    const reply = (await owner.post(`/api/projects/${projectId}/comments/${started.id}/replies`, { body: 'Agreed' })).data.thread.comments[1];
    expect((await viewer.delete(`/api/projects/${projectId}/comments/${started.id}/replies/${reply.id}`)).status).toBe(403);
    expect((await owner.delete(`/api/projects/${projectId}/comments/${started.id}/replies/${started.comments[0].id}`)).status).toBe(400);
    expect((await owner.delete(`/api/projects/${projectId}/comments/${started.id}/replies/${reply.id}`)).status).toBe(200);
    const other = (await comment(owner, '\\maketitle', 'Check the date')).data.thread;
    expect((await viewer.delete(`/api/projects/${projectId}/comments/${other.id}`)).status).toBe(403);
    expect((await viewer.delete(`/api/projects/${projectId}/comments/${started.id}`)).status).toBe(200);
    expect((await threads()).map((item) => item.id)).not.toContain(started.id);
  });

  it('rejects a selection that no longer exists', async () => {
    const result = await owner.post(`/api/projects/${projectId}/comments`, { fileId: mainId, from: 0, quote: 'text that is not there', body: 'Hm' });
    expect(result.status).toBe(409);
  });

  it('takes general comments on the whole project, which MCP lists too', async () => {
    const posted = await viewer.post(`/api/projects/${projectId}/comments`, { body: 'Is the abstract final?' });
    expect(posted.status).toBe(201);
    expect(posted.data.thread).toMatchObject({ file_id: null, path: null, quote: '', anchor: null, detached: false });
    const id = posted.data.thread.id;
    expect((await threads())[0].id).toBe(id);
    expect((await owner.post(`/api/projects/${projectId}/comments/${id}/replies`, { body: 'Not yet' })).status).toBe(201);
    expect((await viewer.post(`/api/projects/${projectId}/comments`, { body: '   ' })).status).toBe(400);

    const mcp = await connectMcp(server.base, (await owner.post('/api/tokens', { name: 'Claude' })).data.token);
    const listed = await mcp.call('list_comments', { project: projectId });
    expect(listed.text).toContain(`[thread ${id}] general comment on the whole project`);
    expect((await mcp.call('reply_to_comment', { project: projectId, thread_id: id, body: 'I can tighten it.' })).text).toContain('on the project');
    await mcp.client.close();
    expect((await owner.post(`/api/projects/${projectId}/comments/${id}/resolve`, {})).data.thread.resolved).toBe(true);
  });

  it('works over MCP', async () => {
    const mcp = await connectMcp(server.base, (await owner.post('/api/tokens', { name: 'Claude Code' })).data.token);
    const ambiguous = await mcp.call('add_comment', { project: projectId, path: 'main.tex', quote: '\\section', body: 'x' });
    expect(ambiguous).toMatchObject({ isError: true });
    expect(ambiguous.text).toContain('matches');

    const added = await mcp.call('add_comment', { project: projectId, path: 'main.tex', quote: '\\section{Conclusion}', body: 'Report the variance too.' });
    expect(added.isError).toBe(false);
    const id = added.text.match(/thread (\S+)\)/)![1];
    // People see who wrote it; only MCP output names the assistant, so it can recognise its own comments.
    expect((await thread(id)).comments[0]).toEqual(expect.objectContaining({ body: 'Report the variance too.', author_name: 'Olivia' }));
    expect((await thread(id)).comments[0]).not.toHaveProperty('client_label');
    const second = await mcp.call('add_comment', { project: projectId, path: 'main.tex', quote: '\\section', occurrence: 2, body: 'Second section' });
    expect(second.isError).toBe(false);

    const listed = await mcp.call('list_comments', { project: projectId, path: 'main.tex' });
    expect(listed.text).toContain(`[thread ${id}] main.tex:`);
    expect(listed.text).toContain('Report the variance too.');
    expect(listed.text).toContain('Claude Code (Olivia)');
    expect(listed.text).toContain('Which figure?');

    expect((await mcp.call('reply_to_comment', { project: projectId, thread_id: id, body: 'Done: added a table.' })).isError).toBe(false);
    expect((await mcp.call('resolve_comment', { project: projectId, thread_id: id })).text).toContain('Resolved');
    expect((await mcp.call('list_comments', { project: projectId })).text).not.toContain(`[thread ${id}]`);
    const all = await mcp.call('list_comments', { project: projectId, include_resolved: true });
    expect(all.text).toMatch(new RegExp(`\\[thread ${id}\\].*RESOLVED by Olivia`));
    expect(all.text).toContain('Done: added a table.');
    await mcp.client.close();
  });
});
