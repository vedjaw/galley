import { KeyRound, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api, errorMessage, timeAgo } from '../api.ts';
import type { ApiToken, User } from '../api.ts';
import { AppHeader, CodeBlock } from '../components/ui.tsx';
import { useSession, useUser } from '../session.tsx';
import { useToast } from '../toasts.tsx';

export function SettingsPage() {
  return (
    <>
      <AppHeader />
      <main className="page" style={{ maxWidth: 820 }}>
        <h1 style={{ marginBottom: 20 }}>Settings</h1>
        <AssistantSection />
        <ProfileSection />
      </main>
    </>
  );
}

interface Client {
  id: string;
  label: string;
  /** Default name for its token. The name labels the assistant's edits and comments in Galley. */
  tokenName: string;
  /** Setup steps, given Galley's MCP endpoint and the token (or a placeholder until one is created). */
  setup: (endpoint: string, token: string) => ReactNode;
}

/** How to add Galley to some common MCP clients. Any other client that speaks MCP over HTTP works the same way. */
const CLIENTS: Client[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    tokenName: 'Claude Code',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">Run this once in a terminal. It makes Galley available in every Claude Code session:</p>
        <CodeBlock>{`claude mcp add --transport http --scope user galley ${endpoint} --header "Authorization: Bearer ${token}"`}</CodeBlock>
        <p className="muted small">
          Claude Code asks before each tool call. Since you review changes in Galley anyway, you can allow its Galley tools with the permission rule{' '}
          <code>mcp__galley</code>.
        </p>
      </>
    ),
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    tokenName: 'Gemini CLI',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">
          Run this once in a terminal. It adds Galley to your user settings (<code>~/.gemini/settings.json</code>); <code>/mcp</code> in Gemini CLI
          shows whether it connected:
        </p>
        <CodeBlock>{`gemini mcp add --scope user --transport http --header "Authorization: Bearer ${token}" galley ${endpoint}`}</CodeBlock>
        <p className="muted small">Gemini CLI turns MCP servers off in folders you haven’t trusted, so run it from a trusted folder.</p>
      </>
    ),
  },
  {
    id: 'codex',
    label: 'Codex (OpenAI)',
    tokenName: 'Codex',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">
          Add this to <code>~/.codex/config.toml</code>:
        </p>
        <CodeBlock>{`[mcp_servers.galley]\nurl = "${endpoint}"\nbearer_token_env_var = "GALLEY_TOKEN"`}</CodeBlock>
        <p className="muted small">
          Codex reads the token from that variable when it starts, so put this line in your shell profile (such as <code>~/.zshrc</code>):
        </p>
        <CodeBlock>{`export GALLEY_TOKEN=${token}`}</CodeBlock>
      </>
    ),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    tokenName: 'Cursor',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">
          Add this to <code>~/.cursor/mcp.json</code>, or to a project’s <code>.cursor/mcp.json</code>:
        </p>
        <CodeBlock>{JSON.stringify({ mcpServers: { galley: { url: endpoint, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}</CodeBlock>
      </>
    ),
  },
  {
    id: 'vscode',
    label: 'VS Code',
    tokenName: 'VS Code',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">
          For GitHub Copilot’s agent mode, add this to a workspace’s <code>.vscode/mcp.json</code>:
        </p>
        <CodeBlock>{JSON.stringify({ servers: { galley: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}</CodeBlock>
      </>
    ),
  },
  {
    id: 'other',
    label: 'Other',
    tokenName: 'AI assistant',
    setup: (endpoint, token) => (
      <>
        <p className="muted small">
          Any assistant that can use an MCP server over HTTP (the “Streamable HTTP” transport) and send a request header works with these two
          settings:
        </p>
        <CodeBlock>{`URL:     ${endpoint}\nHeader:  Authorization: Bearer ${token}`}</CodeBlock>
        <p className="muted small">
          Chat apps in the browser, such as ChatGPT, add MCP servers by signing in with OAuth instead of a token, which Galley doesn’t offer yet.
        </p>
      </>
    ),
  },
];

function rememberedClient(): Client {
  try {
    const id = localStorage.getItem('galley:mcp-client');
    return CLIENTS.find((client) => client.id === id) ?? CLIENTS[0];
  } catch {
    return CLIENTS[0];
  }
}

function AssistantSection() {
  const notify = useToast();
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [client, setClient] = useState(rememberedClient);
  const [name, setName] = useState(client.tokenName);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [error, setError] = useState('');
  const endpoint = `${window.location.origin}/mcp`;

  const load = () => api.get<{ tokens: ApiToken[] }>('/tokens').then((data) => setTokens(data.tokens));
  useEffect(() => {
    void load();
  }, []);

  function choose(next: Client) {
    // The token name follows the chosen assistant until someone types their own.
    if (CLIENTS.some((item) => item.tokenName === name)) setName(next.tokenName);
    setClient(next);
    try {
      localStorage.setItem('galley:mcp-client', next.id);
    } catch {
      // Only a convenience: without storage, the page starts with Claude Code again.
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const result = await api.post<{ name: string; token: string }>('/tokens', { name });
      setCreated(result);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function revoke(token: ApiToken) {
    if (!confirm(`Revoke "${token.name}"? Assistants using it will lose access.`)) return;
    await api.delete(`/tokens/${token.id}`);
    notify(`Revoked "${token.name}"`);
    await load();
  }

  return (
    <section className="card settings-section">
      <h2 className="row">
        <Sparkles size={18} style={{ color: 'var(--ai)' }} /> Connect an AI assistant
      </h2>
      <p className="muted">
        Galley runs an MCP server, the open standard AI assistants use to work with other tools. Connect Claude Code, Gemini CLI, OpenAI’s
        Codex, Cursor, VS Code or any other MCP client, and it can read your projects, edit files, compile, and see LaTeX errors without
        controlling a browser. Unless a project owner turns review off, each change waits in the editor until someone with edit access accepts or
        rejects it, hunk by hunk.
      </p>
      <ol className="steps">
        <li>
          Create a token below. It acts as you: the assistant gets your role in each project, and viewers cannot edit. Its name labels the
          assistant’s edits and comments.
        </li>
        <li>Add Galley to your assistant:</li>
      </ol>
      <div className="row" role="tablist" aria-label="AI assistant" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 4 }}>
        {CLIENTS.map((item) => (
          <button
            key={item.id}
            role="tab"
            aria-selected={item.id === client.id}
            className={`btn btn-small${item.id === client.id ? ' btn-primary' : ''}`}
            onClick={() => choose(item)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {client.setup(endpoint, created?.token ?? '<your-token>')}
      <p className="muted small">
        Then ask it something like “Fix the compile errors in my Galley project <em>Thesis</em>” or “Tighten the abstract of my paper in Galley”.
      </p>

      <div className="section-title">Tokens</div>
      {created && (
        <div className="notice notice-ai" style={{ marginBottom: 12, display: 'block' }}>
          <strong>Copy your new token now. It won’t be shown again.</strong> The setup above already includes it.
          <CodeBlock>{created.token}</CodeBlock>
        </div>
      )}
      <form className="row" onSubmit={create} style={{ marginBottom: 8 }}>
        <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="Token name, e.g. Gemini CLI on laptop" maxLength={60} />
        <button className="btn btn-primary" disabled={!name.trim()}>
          <KeyRound size={15} /> Create token
        </button>
      </form>
      {error && <p className="error-text">{error}</p>}
      {tokens.map((token) => (
        <div className="token-row" key={token.id}>
          <KeyRound size={16} className="faint" />
          <div className="spacer">
            <div style={{ fontWeight: 600 }}>{token.name}</div>
            <div className="muted small">
              <span className="mono">{token.token_hint}</span> · created {timeAgo(token.created_at)} ·{' '}
              {token.last_used_at ? `last used ${timeAgo(token.last_used_at)}` : 'never used'}
            </div>
          </div>
          <button className="btn btn-small" onClick={() => revoke(token)}>
            <Trash2 size={13} /> Revoke
          </button>
        </div>
      ))}
    </section>
  );
}

function ProfileSection() {
  const user = useUser();
  const { setUser } = useSession();
  const notify = useToast();
  const [name, setName] = useState(user.name);
  const [passwords, setPasswords] = useState({ currentPassword: '', newPassword: '' });
  const [error, setError] = useState('');

  async function save(event: FormEvent, body: object) {
    event.preventDefault();
    setError('');
    try {
      const result = await api.patch<{ user: User }>('/auth/me', body);
      setUser(result.user);
      setPasswords({ currentPassword: '', newPassword: '' });
      notify('Saved', { tone: 'success' });
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section className="card settings-section">
      <h2>Profile</h2>
      <p className="muted">Signed in as {user.email}.</p>
      <form className="row" onSubmit={(event) => save(event, { name })} style={{ marginBottom: 18 }}>
        <input className="input" value={name} onChange={(event) => setName(event.target.value)} aria-label="Name" />
        <button className="btn" disabled={!name.trim() || name === user.name}>
          Save name
        </button>
      </form>
      <form onSubmit={(event) => save(event, passwords)}>
        <div className="row">
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            placeholder="Current password"
            value={passwords.currentPassword}
            onChange={(event) => setPasswords((p) => ({ ...p, currentPassword: event.target.value }))}
          />
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="New password (8+ characters)"
            minLength={8}
            value={passwords.newPassword}
            onChange={(event) => setPasswords((p) => ({ ...p, newPassword: event.target.value }))}
          />
          <button className="btn" disabled={!passwords.currentPassword || passwords.newPassword.length < 8}>
            Change password
          </button>
        </div>
      </form>
      {error && <p className="error-text">{error}</p>}
    </section>
  );
}
