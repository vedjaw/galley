import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClient, share, startTestServer } from './helpers.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(() => server.close());

async function person(email: string, name: string) {
  const client = new ApiClient(server.base);
  await client.signup(email, name);
  return { client, id: (await client.get('/api/auth/me')).data.user.id as string };
}

const roleIn = async (client: ApiClient, projectId: string) => (await client.get(`/api/projects/${projectId}`)).data.role;

describe('owners', () => {
  it('makes a member an owner, never someone who has not joined, and always keeps one', async () => {
    const alice = await person('alice@example.com', 'Alice');
    const bob = await person('bob@example.com', 'Bob');
    const projectId = (await alice.client.post('/api/projects', { name: 'Paper', template: 'blank' })).data.project.id;
    const members = `/api/projects/${projectId}/members`;

    expect((await alice.client.post(members, { email: 'bob@example.com', role: 'owner' })).status).toBe(400);
    expect((await alice.client.patch(`${members}/${alice.id}`, { role: 'editor' })).status).toBe(400);
    expect((await alice.client.delete(`${members}/${alice.id}`)).status).toBe(400);

    await share(alice.client, bob.client, projectId, 'bob@example.com', 'viewer');
    expect((await bob.client.patch(`${members}/${bob.id}`, { role: 'owner' })).status).toBe(403);
    expect((await alice.client.patch(`${members}/${bob.id}`, { role: 'owner' })).status).toBe(200);
    expect(await roleIn(bob.client, projectId)).toBe('owner');
    expect((await bob.client.get('/api/projects')).data.projects[0]).toMatchObject({ role: 'owner', owner_name: 'Alice', owners: 2, people: 2 });

    // Owners are equals: Bob renames the project and makes Alice an editor, which leaves him the only owner.
    expect((await bob.client.patch(`/api/projects/${projectId}`, { name: 'Our paper' })).status).toBe(200);
    expect((await bob.client.patch(`${members}/${alice.id}`, { role: 'editor' })).status).toBe(200);
    expect(await roleIn(alice.client, projectId)).toBe('editor');
    expect((await bob.client.patch(`${members}/${bob.id}`, { role: 'viewer' })).status).toBe(400);
    expect((await bob.client.delete(`${members}/${bob.id}`)).status).toBe(400);
    // The email form changes the roles of people who joined, but never an owner's.
    expect((await bob.client.post(members, { email: 'bob@example.com', role: 'viewer' })).status).toBe(400);
    const list = (await alice.client.get(members)).data.members.map((member: { email: string; role: string }) => [member.email, member.role]);
    expect(list).toEqual([
      ['bob@example.com', 'owner'],
      ['alice@example.com', 'editor'],
    ]);
  });

  it('hands a project over in one step, after which the old owner can leave', async () => {
    const carol = await person('carol@example.com', 'Carol');
    const dan = await person('dan@example.com', 'Dan');
    const projectId = (await carol.client.post('/api/projects', { name: 'Thesis', template: 'blank' })).data.project.id;
    const members = `/api/projects/${projectId}/members`;
    await share(carol.client, dan.client, projectId, 'dan@example.com', 'editor');

    expect((await carol.client.patch(`${members}/${carol.id}`, { role: 'owner', transfer: true })).status).toBe(400);
    expect((await carol.client.patch(`${members}/${dan.id}`, { role: 'owner', transfer: true })).status).toBe(200);
    expect(await roleIn(dan.client, projectId)).toBe('owner');
    expect(await roleIn(carol.client, projectId)).toBe('editor');
    expect((await carol.client.patch(`${members}/${dan.id}`, { role: 'editor' })).status).toBe(403);
    expect((await carol.client.delete(`${members}/${carol.id}`)).status).toBe(200);
    expect((await carol.client.get(`/api/projects/${projectId}`)).status).toBe(404);
  });

  it('keeps a co-owned project when one of its owners deletes their account', async () => {
    const erin = await person('erin@example.com', 'Erin');
    const finn = await person('finn@example.com', 'Finn');
    const shared = (await erin.client.post('/api/projects', { name: 'Shared', template: 'blank' })).data.project.id;
    const solo = (await erin.client.post('/api/projects', { name: 'Solo', template: 'blank' })).data.project.id;
    await share(erin.client, finn.client, shared, 'finn@example.com', 'editor');
    await share(erin.client, finn.client, solo, 'finn@example.com', 'editor');
    await erin.client.patch(`/api/projects/${shared}/members/${finn.id}`, { role: 'owner' });

    expect((await erin.client.post('/api/auth/me/delete', { password: 'correct horse battery' })).status).toBe(200);
    expect((await finn.client.get(`/api/projects/${solo}`)).status).toBe(404);
    expect(await roleIn(finn.client, shared)).toBe('owner');
    expect((await finn.client.get(`/api/projects/${shared}/members`)).data.members).toEqual([expect.objectContaining({ email: 'finn@example.com', role: 'owner' })]);
  });
});
