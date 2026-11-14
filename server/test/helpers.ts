import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/app.ts';
import { captureMail } from '../src/mail.ts';

/** Every test server's outgoing email lands here instead of going out over SMTP. */
export const outbox = captureMail();

/** The newest sign-up code emailed to an address. */
export function latestCode(email: string): string {
  const mail = [...outbox].reverse().find((item) => item.to === email && / is your Galley code$/.test(item.subject));
  const code = mail?.subject.match(/^(\d{6}) /)?.[1];
  if (!code) throw new Error(`No sign-up code was emailed to ${email}`);
  return code;
}

export async function startTestServer() {
  const app = await startServer({ web: 'none', port: 0, host: '127.0.0.1', db: { inMemory: true } });
  return { ...app, base: `http://127.0.0.1:${app.port}` };
}

/** A browser-like API client that keeps the session cookie. */
export class ApiClient {
  base: string;
  cookie = '';

  constructor(base: string) {
    this.base = base;
  }

  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> {
    const isBinary = body instanceof Uint8Array;
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        'x-requested-with': 'galley',
        ...(body !== undefined ? { 'content-type': isBinary ? 'application/octet-stream' : 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : isBinary ? body : JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const type = response.headers.get('content-type') ?? '';
    const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { status: response.status, data: data as T };
  }

  get = <T = any>(path: string) => this.request<T>('GET', path);
  post = <T = any>(path: string, body?: unknown) => this.request<T>('POST', path, body ?? {});
  patch = <T = any>(path: string, body: unknown) => this.request<T>('PATCH', path, body);
  delete = <T = any>(path: string) => this.request<T>('DELETE', path);

  async signup(email: string, name = email.split('@')[0], extra: Record<string, unknown> = {}) {
    const asked = await this.post('/api/auth/signup/code', { email, invite: extra.invite });
    if (asked.status !== 200) throw new Error(`asking for a sign-up code failed: ${JSON.stringify(asked.data)}`);
    const result = await this.post('/api/auth/signup', { email, name, password: 'correct horse battery', code: latestCode(email), ...extra });
    if (result.status !== 201) throw new Error(`signup failed: ${JSON.stringify(result.data)}`);
    return result.data.user as { id: string; email: string; name: string };
  }
}

export async function connectMcp(base: string, token: string) {
  const client = new McpClient({ name: 'galley-tests', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
      return { text: result.content.map((part) => part.text).join('\n'), isError: Boolean(result.isError) };
    },
  };
}

/** Shares a project the way people do: the owner invites an email, and that person accepts. */
export async function share(owner: ApiClient, member: ApiClient, projectId: string, email: string, role: 'editor' | 'viewer') {
  const invited = await owner.post(`/api/projects/${projectId}/members`, { email, role });
  if (!invited.data.invite) throw new Error(`Inviting ${email} failed: ${JSON.stringify(invited.data)}`);
  const accepted = await member.post(`/api/invites/${invited.data.invite.token}/accept`);
  if (accepted.status !== 200) throw new Error(`Accepting the invite failed: ${JSON.stringify(accepted.data)}`);
}
