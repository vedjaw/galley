import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSynctex, pdfToSource, sourceToPdf } from '../../web/src/editor/synctex.ts';
import { ApiClient, latestCode, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let other: ApiClient;
let projectId: string;

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  other = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia Owner');
  await other.signup('bob@example.com', 'Bob');
  const created = await owner.post('/api/projects', { name: 'Paper', template: 'article' });
  projectId = created.data.project.id;
});

afterAll(async () => {
  await server.close();
});

describe('auth', () => {
  it('rejects duplicate emails, wrong passwords and missing CSRF headers', async () => {
    const client = new ApiClient(server.base);
    // Sign-up stops at the first step for an address that already has an account.
    expect((await client.post('/api/auth/signup/code', { email: 'OWNER@example.com' })).status).toBe(409);
    expect((await client.post('/api/auth/login', { email: 'owner@example.com', password: 'nope-nope' })).status).toBe(401);
    expect((await client.request('POST', '/api/auth/login', { email: 'owner@example.com', password: 'x' }, { 'x-requested-with': '' })).status).toBe(403);
    expect((await client.post('/api/auth/login', { email: 'owner@example.com', password: 'correct horse battery' })).status).toBe(200);
    expect((await client.get('/api/auth/me')).data.user.email).toBe('owner@example.com');
  });
});

describe('projects and permissions', () => {
  it('creates a project from the template', async () => {
    const { data } = await owner.get(`/api/projects/${projectId}`);
    expect(data.role).toBe('owner');
    expect(data.files.map((file: { path: string }) => file.path)).toEqual(['main.tex', 'references.bib']);
  });

  it('hides projects from non-members', async () => {
    expect((await other.get(`/api/projects/${projectId}`)).status).toBe(404);
    expect((await other.get('/api/projects')).data.projects).toHaveLength(0);
    // Knowing a project's id gets an outsider nowhere: every way in answers as if the project did not exist.
    const base = `/api/projects/${projectId}`;
    const fileId = (await owner.get(base)).data.files[0].id;
    for (const path of [`/files/${fileId}/raw`, `/files/${fileId}/suggestion`, '/proposals', '/comments', '/members', '/events', '/output.pdf', '/output.log', '/download']) {
      expect((await other.get(base + path)).status, path).toBe(404);
    }
    expect((await other.post(`${base}/comments`, { body: 'Hello' })).status).toBe(404);
    expect((await other.post(`${base}/compile`)).status).toBe(404);
    expect((await other.patch(base, { name: 'Mine now' })).status).toBe(404);
    expect((await other.delete(base)).status).toBe(404);
  });

  it('lets the owner invite, change and remove a member', async () => {
    const invited = await owner.post(`/api/projects/${projectId}/members`, { email: 'bob@example.com', role: 'viewer' });
    expect(invited.data.invite).toMatchObject({ email: 'bob@example.com', role: 'viewer', has_account: true });
    // Nothing changes for Bob until he accepts; meanwhile the invitation waits on his home page.
    expect((await other.get(`/api/projects/${projectId}`)).status).toBe(404);
    expect((await other.get('/api/invites')).data.invites).toEqual([
      expect.objectContaining({ project_id: projectId, project_name: 'Paper', role: 'viewer', invited_by: 'Olivia Owner' }),
    ]);
    expect((await other.post(`/api/invites/${invited.data.invite.token}/accept`)).data.projectId).toBe(projectId);
    expect((await other.get('/api/invites')).data.invites).toEqual([]);
    const bobId = (await other.get('/api/auth/me')).data.user.id;

    expect((await other.get(`/api/projects/${projectId}`)).data.role).toBe('viewer');
    expect((await other.post(`/api/projects/${projectId}/files`, { path: 'notes.tex' })).status).toBe(403);
    expect((await other.post(`/api/projects/${projectId}/members`, { email: 'x@example.com', role: 'editor' })).status).toBe(403);

    await owner.patch(`/api/projects/${projectId}/members/${bobId}`, { role: 'editor' });
    expect((await other.post(`/api/projects/${projectId}/files`, { path: 'notes.tex', content: 'hi' })).status).toBe(201);
    expect((await other.patch(`/api/projects/${projectId}`, { name: 'Hijacked' })).status).toBe(403);

    const members = await owner.get(`/api/projects/${projectId}/members`);
    expect(members.data.members).toEqual([
      expect.objectContaining({ email: 'owner@example.com', role: 'owner' }),
      expect.objectContaining({ email: 'bob@example.com', role: 'editor' }),
    ]);

    await owner.delete(`/api/projects/${projectId}/members/${bobId}`);
    expect((await other.get(`/api/projects/${projectId}`)).status).toBe(404);
  });

  it('invites someone without an account through a link', async () => {
    const invited = await owner.post(`/api/projects/${projectId}/members`, { email: 'carol@example.com', role: 'editor' });
    const token = invited.data.invite.token;
    const carol = new ApiClient(server.base);
    const info = (await carol.get(`/api/invites/${token}`)).data;
    expect(info).toMatchObject({ projectName: 'Paper', role: 'editor', forYou: null });
    expect(info).not.toHaveProperty('email');
    // An account needs the code emailed to its address: the link alone is not enough.
    expect((await carol.post('/api/auth/signup', { email: 'carol@example.com', name: 'Carol', password: 'correct horse battery', invite: token })).status).toBe(400);
    await carol.signup('carol@example.com', 'Carol', { invite: token });
    expect((await carol.get(`/api/projects/${projectId}`)).data.role).toBe('editor');
    expect((await carol.get(`/api/invites/${token}`)).status).toBe(404);
  });

  it('keeps an invite for the address it was sent to', async () => {
    const token = (await owner.post(`/api/projects/${projectId}/members`, { email: 'dave@example.com', role: 'editor' })).data.invite.token;
    // Neither the owner opening the link nor anyone else can use it up or throw it away.
    expect((await owner.post(`/api/invites/${token}/accept`)).status).toBe(403);
    expect((await other.post(`/api/invites/${token}/decline`)).status).toBe(403);
    const stranger = new ApiClient(server.base);
    expect((await stranger.post('/api/auth/signup/code', { email: 'mallory@example.com', invite: token })).status).toBe(403);
    expect((await stranger.post('/api/auth/signup', { email: 'mallory@example.com', name: 'Mallory', password: 'correct horse battery', invite: token, code: '000000' })).status).toBe(403);
    // Holding the link reveals nothing about who it is for; a signed-in visitor only learns that it is not theirs.
    expect((await stranger.get(`/api/invites/${token}`)).data).not.toHaveProperty('email');
    expect((await owner.get(`/api/invites/${token}`)).data.forYou).toBe(false);

    const dave = new ApiClient(server.base);
    await dave.signup('dave@example.com', 'Dave', { invite: token });
    expect((await dave.get(`/api/projects/${projectId}`)).data.role).toBe('editor');
  });

  it('creates an account only with the code emailed to its address', async () => {
    const eve = new ApiClient(server.base);
    expect((await eve.post('/api/auth/signup/code', { email: 'eve@example.com' })).status).toBe(200);
    const code = latestCode('eve@example.com');
    const attempt = (guess: string) => eve.post('/api/auth/signup', { email: 'eve@example.com', name: 'Eve', password: 'correct horse battery', code: guess });
    expect((await attempt(code === '000000' ? '111111' : '000000')).status).toBe(400);
    expect((await attempt(code)).status).toBe(201);
    expect((await eve.get('/api/auth/me')).data.user.email).toBe('eve@example.com');
    expect((await new ApiClient(server.base).post('/api/auth/signup/code', { email: 'eve@example.com' })).status).toBe(409);
  });

  it('lets the invitee decline', async () => {
    await owner.post(`/api/projects/${projectId}/members`, { email: 'bob@example.com', role: 'editor' });
    const [pending] = (await other.get('/api/invites')).data.invites;
    expect((await other.post(`/api/invites/${pending.token}/decline`)).status).toBe(200);
    expect((await owner.get(`/api/projects/${projectId}/members`)).data.invites.map((item: { email: string }) => item.email)).not.toContain('bob@example.com');
    expect((await other.get(`/api/projects/${projectId}`)).status).toBe(404);
  });

  it('keeps a profile photo and shows it only to signed-in people', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const saved = await owner.request('PUT', '/api/auth/me/photo', new Uint8Array(png));
    const me = (await owner.get('/api/auth/me')).data.user;
    expect(me.photo).toBe(saved.data.user.photo);
    const served = await other.get(`/api/users/${me.id}/photo?v=${me.photo}`);
    expect(served.status).toBe(200);
    expect(Buffer.from(served.data)).toEqual(png);
    expect((await new ApiClient(server.base).get(`/api/users/${me.id}/photo`)).status).toBe(401);
    expect((await owner.request('PUT', '/api/auth/me/photo', new TextEncoder().encode('<svg onload="alert(1)"/>'))).status).toBe(400);
    expect((await owner.delete('/api/auth/me/photo')).data.user.photo).toBeNull();
    expect((await other.get(`/api/users/${me.id}/photo`)).status).toBe(404);
  });

  it('validates file paths', async () => {
    for (const path of ['../escape.tex', '/abs/../x.tex', '.latexmkrc', 'dir/latexmkrc', 'a\\b.tex']) {
      expect((await owner.post(`/api/projects/${projectId}/files`, { path })).status, path).toBe(400);
    }
    expect((await owner.post(`/api/projects/${projectId}/files`, { path: 'main.tex/x.tex' })).status).toBe(409);
  });

  it('uploads binary files and serves them sandboxed', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const uploaded = await owner.request('PUT', `/api/projects/${projectId}/upload?path=figures/dot.png`, png);
    expect(uploaded.data.file.kind).toBe('binary');
    const raw = await fetch(`${server.base}/api/projects/${projectId}/files/${uploaded.data.file.id}/raw`, { headers: { cookie: owner.cookie } });
    expect(raw.headers.get('content-security-policy')).toBe('sandbox');
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(Buffer.from(png));
  });
});

describe('compiling', () => {
  it('compiles the template with BibTeX and serves the PDF', async () => {
    const { data } = await owner.post(`/api/projects/${projectId}/compile`);
    expect(data.build.errors).toEqual([]);
    expect(data.build.status).toBe('success');
    expect(data.build.pages).toBeGreaterThanOrEqual(1);
    const pdf = await owner.get(`/api/projects/${projectId}/output.pdf`);
    expect(pdf.status).toBe(200);
    expect((pdf.data as Buffer).subarray(0, 4).toString()).toBe('%PDF');
  }, 120_000);

  it('reports errors with file and line', async () => {
    const broken = await owner.post('/api/projects', { name: 'Broken', template: 'blank' });
    const id = broken.data.project.id;
    const doc = new TextEncoder().encode('\\documentclass{article}\n\\begin{document}\nHello\n\\undefinedmacro\n\\end{document}\n');
    await owner.request('PUT', `/api/projects/${id}/upload?path=main.tex`, doc);
    const { data } = await owner.post(`/api/projects/${id}/compile`);
    expect(data.build.status).toBe('error');
    expect(data.build.errors[0]).toMatchObject({ file: 'main.tex', line: 4, message: 'Undefined control sequence.' });
  }, 120_000);

  it('maps source lines to PDF positions and back with SyncTeX', async () => {
    const id = (await owner.post('/api/projects', { name: 'Sync', template: 'blank' })).data.project.id;
    const upload = (path: string, text: string) => owner.request('PUT', `/api/projects/${id}/upload?path=${path}`, new TextEncoder().encode(text));
    await upload('main.tex', '\\documentclass{article}\n\\begin{document}\nA first paragraph.\n\n\\input{sections/intro}\n\\end{document}\n');
    await upload('sections/intro.tex', 'Some text.\n\n\\newpage\nA paragraph on the second page.\n');
    expect((await owner.post(`/api/projects/${id}/compile`)).data.build.status).toBe('success');

    const text = (await owner.get(`/api/projects/${id}/output.synctex`)).data.toString();
    expect(text).toMatch(/^Input:\d+:sections\/intro\.tex$/m);
    expect(text).not.toContain('run-');
    const sync = parseSynctex(text);
    const target = sourceToPdf(sync, 'sections/intro.tex', 4)!;
    expect(target.page).toBe(2);
    const [line] = target.rects;
    expect(pdfToSource(sync, 2, line.x + 20, line.y + line.height / 2, (path) => path.endsWith('.tex'))).toEqual({ file: 'sections/intro.tex', line: 4 });
    expect(pdfToSource(sync, 1, line.x + 20, line.y + line.height / 2, (path) => path.endsWith('.tex'))).toEqual({ file: 'main.tex', line: 3 });

    // An unchanged rebuild reuses the cached PDF without running TeX, and must keep its SyncTeX data.
    await owner.post(`/api/projects/${id}/compile`);
    const cached = (await owner.get(`/api/projects/${id}/output.synctex`)).data.toString();
    expect(sourceToPdf(parseSynctex(cached), 'sections/intro.tex', 4)).toEqual(target);
  }, 120_000);

  async function compileSource(name: string, source: string, compiler = 'pdflatex'): Promise<string> {
    const id = (await owner.post('/api/projects', { name, template: 'blank' })).data.project.id;
    await owner.patch(`/api/projects/${id}`, { compiler });
    await owner.request('PUT', `/api/projects/${id}/upload?path=main.tex`, new TextEncoder().encode(source));
    await owner.post(`/api/projects/${id}/compile`);
    return (await owner.get(`/api/projects/${id}/output.log`)).data.toString();
  }

  it('does not pass the server environment to TeX', async () => {
    process.env.GALLEY_TEST_SECRET = 'do-not-leak';
    const log = await compileSource(
      'Env',
      '\\documentclass{article}\n\\begin{document}\n\\directlua{texio.write_nl("PROBE=" .. (os.getenv("GALLEY_TEST_SECRET") or "none"))}\nx\n\\end{document}\n',
      'lualatex',
    );
    expect(log).toContain('PROBE=none');
    expect(log).not.toContain('do-not-leak');
  }, 180_000);

  it.skipIf(process.getuid?.() !== 0)('cannot read files private to the server user (Docker / root only)', async () => {
    const secret = `/root/galley-secret-${Date.now()}.tex`;
    const fs = await import('node:fs/promises');
    await fs.writeFile(secret, 'TOPSECRETVALUE', { mode: 0o600 });
    try {
      const log = await compileSource('Sneaky', `\\documentclass{article}\n\\begin{document}\n\\input{${secret}}\n\\end{document}\n`);
      expect(log).not.toContain('TOPSECRETVALUE');
    } finally {
      await fs.rm(secret, { force: true });
    }
  }, 120_000);
});
