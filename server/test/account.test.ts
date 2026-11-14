import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, share, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(() => server.close());

describe('deleting an account', () => {
  it('needs the password, takes owned projects and memberships with it, and signs out', async () => {
    const alice = new ApiClient(server.base);
    await alice.signup('alice@example.com', 'Alice');
    const bob = new ApiClient(server.base);
    await bob.signup('bob@example.com', 'Bob');
    const alicesProject = (await alice.post('/api/projects', { name: 'Alice paper', template: 'blank' })).data.project.id;
    const bobsProject = (await bob.post('/api/projects', { name: 'Bob paper', template: 'blank' })).data.project.id;
    await share(alice, bob, alicesProject, 'bob@example.com', 'editor');
    await share(bob, alice, bobsProject, 'alice@example.com', 'editor');

    expect((await alice.post('/api/auth/me/delete', { password: 'not my password' })).status).toBe(400);
    expect((await alice.post('/api/auth/me/delete', { password: 'correct horse battery' })).status).toBe(200);
    expect((await alice.get('/api/auth/me')).data.user).toBeNull();
    expect((await bob.get(`/api/projects/${alicesProject}`)).status).toBe(404);
    expect((await bob.get(`/api/projects/${bobsProject}/members`)).data.members).toEqual([expect.objectContaining({ email: 'bob@example.com', role: 'owner' })]);
    expect((await new ApiClient(server.base).post('/api/auth/login', { email: 'alice@example.com', password: 'correct horse battery' })).status).toBe(401);
  }, 20_000);
});
