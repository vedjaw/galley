import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../src/config.ts';
import { ApiClient, outbox, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  (config.adminEmails as string[]).push('boss@example.com');
  server = await startTestServer();
});

afterAll(() => server.close());

describe('the admin pages', () => {
  it('are only for ADMIN_EMAILS, and list, reset, download and delete', async () => {
    const boss = new ApiClient(server.base);
    await boss.signup('boss@example.com', 'Boss');
    const ana = new ApiClient(server.base);
    await ana.signup('ana@example.com', 'Ana');
    const anaId = (await ana.get('/api/auth/me')).data.user.id;
    const projectId = (await ana.post('/api/projects', { name: 'Ana paper', template: 'blank' })).data.project.id;
    await ana.post(`/api/projects/${projectId}/members`, { email: 'someone@example.com', role: 'viewer' });

    expect((await boss.get('/api/auth/me')).data.user.admin).toBe(true);
    expect((await ana.get('/api/auth/me')).data.user.admin).toBe(false);
    expect((await ana.get('/api/admin/overview')).status).toBe(404);
    expect((await ana.delete(`/api/admin/projects/${projectId}`)).status).toBe(404);

    const overview = (await boss.get('/api/admin/overview')).data;
    expect(overview.users.map((person: { email: string }) => person.email)).toEqual(['boss@example.com', 'ana@example.com']);
    expect(overview.projects).toEqual([expect.objectContaining({ name: 'Ana paper', owners: 'Ana', people: 1 })]);
    expect(overview.invites).toEqual([expect.objectContaining({ email: 'someone@example.com', project_name: 'Ana paper' })]);

    expect((await boss.post(`/api/admin/users/${anaId}/reset`)).data).toEqual({ emailed: true, link: null });
    expect(outbox.at(-1)).toMatchObject({ to: 'ana@example.com', subject: 'Reset your Galley password' });
    const zip = await fetch(`${server.base}/api/admin/projects/${projectId}/download`, { headers: { cookie: boss.cookie } });
    expect(zip.headers.get('content-type')).toBe('application/zip');

    expect((await boss.delete(`/api/admin/invites/${overview.invites[0].id}`)).status).toBe(200);
    expect((await boss.delete(`/api/admin/projects/${projectId}`)).status).toBe(200);
    expect((await ana.get(`/api/projects/${projectId}`)).status).toBe(404);
    expect((await boss.delete(`/api/admin/users/${(await boss.get('/api/auth/me')).data.user.id}`)).status).toBe(400);
    expect((await boss.delete(`/api/admin/users/${anaId}`)).status).toBe(200);
    expect((await ana.get('/api/auth/me')).data.user).toBeNull();
  }, 20_000);
});
