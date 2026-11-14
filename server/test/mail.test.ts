import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiClient, outbox, startTestServer } from './helpers.ts';
const lastMailTo = (to: string) => [...outbox].reverse().find((mail) => mail.to === to);

let server: Awaited<ReturnType<typeof startTestServer>>;
let owner: ApiClient;
let projectId: string;

beforeAll(async () => {
  server = await startTestServer();
  owner = new ApiClient(server.base);
  await owner.signup('owner@example.com', 'Olivia');
  projectId = (await owner.post('/api/projects', { name: 'Paper', template: 'article' })).data.project.id;
});

afterAll(async () => {
  await server.close();
});

describe('sharing by email', () => {
  it('emails an invite link with which a new person signs up and joins', async () => {
    const result = await owner.post(`/api/projects/${projectId}/members`, { email: 'newcomer@example.com', role: 'viewer', send: true });
    expect(result.status).toBe(201);
    expect(result.data).toMatchObject({ emailed: true, emailError: null });
    expect(result.data.link.endsWith(`/invite/${result.data.invite.token}`)).toBe(true);
    const mail = lastMailTo('newcomer@example.com')!;
    expect(mail.subject).toBe('Olivia invited you to “Paper” on Galley');
    expect(mail.text).toContain(result.data.link);
    expect(mail.replyTo).toBe('owner@example.com');

    const newcomer = new ApiClient(server.base);
    await newcomer.signup('newcomer@example.com', 'Nia', { invite: result.data.invite.token });
    expect((await newcomer.get(`/api/projects/${projectId}`)).data.role).toBe('viewer');
  });

  it('emails an invitation to someone who already has an account', async () => {
    const bob = new ApiClient(server.base);
    await bob.signup('bob@example.com', 'Bob');
    const result = await owner.post(`/api/projects/${projectId}/members`, { email: 'bob@example.com', role: 'editor', send: true });
    expect(result.data.invite.has_account).toBe(true);
    expect(result.data.link.endsWith(`/invite/${result.data.invite.token}`)).toBe(true);
    const mail = lastMailTo('bob@example.com')!;
    expect(mail.subject).toBe('Olivia invited you to “Paper” on Galley');
    expect(mail.text).toContain(result.data.link);
    expect((await bob.post(`/api/invites/${result.data.invite.token}/accept`)).status).toBe(200);
  });

  it('only copies the link unless asked to send it, and emails a pending invite on request', async () => {
    const created = await owner.post(`/api/projects/${projectId}/members`, { email: 'later@example.com', role: 'editor' });
    expect(created.data).toMatchObject({ emailed: false, emailError: null });
    expect(lastMailTo('later@example.com')).toBeUndefined();
    const resent = await owner.post(`/api/projects/${projectId}/invites/${created.data.invite.id}/send`);
    expect(resent.status).toBe(200);
    expect(lastMailTo('later@example.com')!.text).toContain(`/invite/${created.data.invite.token}`);
  });
});

describe('password reset', () => {
  it('sets a new password from a one-time emailed link and signs out other sessions', async () => {
    const elsewhere = new ApiClient(server.base);
    expect((await elsewhere.post('/api/auth/login', { email: 'owner@example.com', password: 'correct horse battery' })).status).toBe(200);

    const browser = new ApiClient(server.base);
    expect((await browser.post('/api/auth/forgot', { email: 'owner@example.com' })).data).toEqual({ ok: true, mail: true });
    await vi.waitFor(() => expect(lastMailTo('owner@example.com')?.subject).toBe('Reset your Galley password'));
    const link = lastMailTo('owner@example.com')!.text.match(/\S+\/reset-password\?token=\S+/)![0];
    const token = new URL(link).searchParams.get('token');

    // A rejected password does not use up the link.
    expect((await browser.post('/api/auth/reset', { token, password: 'short' })).status).toBe(400);
    const reset = await browser.post('/api/auth/reset', { token, password: 'a brand new password' });
    expect(reset.status).toBe(200);
    expect((await browser.get('/api/auth/me')).data.user?.email).toBe('owner@example.com');
    expect((await elsewhere.get('/api/auth/me')).data.user).toBeNull();
    expect((await browser.post('/api/auth/reset', { token, password: 'another new password' })).status).toBe(400);
    expect((await new ApiClient(server.base).post('/api/auth/login', { email: 'owner@example.com', password: 'a brand new password' })).status).toBe(200);
  });

  it('answers the same for an unknown email and sends nothing', async () => {
    const before = outbox.length;
    expect((await new ApiClient(server.base).post('/api/auth/forgot', { email: 'nobody@example.com' })).data).toEqual({ ok: true, mail: true });
    expect(outbox.length).toBe(before);
  });
});

describe('signing in with an emailed code', () => {
  async function emailedCode(client: ApiClient, email: string) {
    expect((await client.post('/api/auth/login/code', { email })).data).toEqual({ ok: true, mail: true });
    const code = () => lastMailTo(email)?.subject.match(/^(\d{6}) is your Galley sign-in code$/)?.[1];
    await vi.waitFor(() => expect(code()).toBeDefined());
    return { code: code()!, wrong: code() === '000000' ? '111111' : '000000' };
  }

  it('signs in without the password, once per code', async () => {
    const browser = new ApiClient(server.base);
    const { code, wrong } = await emailedCode(browser, 'owner@example.com');
    expect((await browser.post('/api/auth/login', { email: 'owner@example.com', code: wrong })).status).toBe(400);
    expect((await browser.post('/api/auth/login', { email: 'owner@example.com', code })).status).toBe(200);
    expect((await browser.get('/api/auth/me')).data.user?.email).toBe('owner@example.com');
    expect((await new ApiClient(server.base).post('/api/auth/login', { email: 'owner@example.com', code })).status).toBe(400);
  });

  it('gives up on a code after a few wrong tries, and tells nothing about unknown addresses', async () => {
    const browser = new ApiClient(server.base);
    const { code, wrong } = await emailedCode(browser, 'bob@example.com');
    for (let attempt = 0; attempt < 5; attempt++) await browser.post('/api/auth/login', { email: 'bob@example.com', code: wrong });
    expect((await browser.post('/api/auth/login', { email: 'bob@example.com', code })).status).toBe(400);

    const before = outbox.length;
    expect((await browser.post('/api/auth/login/code', { email: 'nobody@example.com' })).data).toEqual({ ok: true, mail: true });
    expect((await browser.post('/api/auth/login', { email: 'nobody@example.com', code: '123456' })).status).toBe(400);
    expect(outbox.length).toBe(before);
  });
});
