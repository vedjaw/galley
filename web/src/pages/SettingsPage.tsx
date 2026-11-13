import { KeyRound, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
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
        <ClaudeCodeSection />
        <ProfileSection />
      </main>
    </>
  );
}

function ClaudeCodeSection() {
  const notify = useToast();
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [name, setName] = useState('Claude Code');
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [error, setError] = useState('');
  const endpoint = `${window.location.origin}/mcp`;

  const load = () => api.get<{ tokens: ApiToken[] }>('/tokens').then((data) => setTokens(data.tokens));
  useEffect(() => {
    void load();
  }, []);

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
    if (!confirm(`Revoke "${token.name}"? Claude Code sessions using it will lose access.`)) return;
    await api.delete(`/tokens/${token.id}`);
    notify(`Revoked "${token.name}"`);
    await load();
  }

  const secret = created?.token ?? '<your-token>';
  return (
    <section className="card settings-section">
      <h2 className="row">
        <Sparkles size={18} style={{ color: 'var(--ai)' }} /> Connect Claude Code
      </h2>
      <p className="muted">
        Galley exposes an MCP server, so any Claude Code session can read your projects, edit files, compile, and see LaTeX errors without
        controlling a browser. Unless a project owner turns review off, each change waits in the editor until someone with edit access
        accepts or rejects it, hunk by hunk.
      </p>
      <ol className="steps">
        <li>Create a personal token below. It acts as you: Claude gets your role in each project, and viewers cannot edit.</li>
        <li>Run this once in a terminal. It makes Galley available in every Claude Code session:</li>
      </ol>
      <CodeBlock>{`claude mcp add --transport http --scope user galley ${endpoint} --header "Authorization: Bearer ${secret}"`}</CodeBlock>
      <p className="muted small">
        Then ask Claude something like “Fix the compile errors in my Galley project <em>Thesis</em>” or “Tighten the abstract of my paper in
        Galley”. To share the setup with a repository instead, add this to its <code>.mcp.json</code> and export <code>GALLEY_TOKEN</code>:
      </p>
      <CodeBlock>{JSON.stringify({ mcpServers: { galley: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${GALLEY_TOKEN}' } } } }, null, 2)}</CodeBlock>
      <p className="muted small">
        Claude Code also asks before each tool call. Since you review changes here anyway, you can allow the Galley tools in Claude Code with
        the permission rule <code>mcp__galley</code>.
      </p>

      <div className="section-title">Tokens</div>
      {created && (
        <div className="notice notice-ai" style={{ marginBottom: 12, display: 'block' }}>
          <strong>Copy your new token now. It won’t be shown again.</strong> The command above already includes it.
          <CodeBlock>{created.token}</CodeBlock>
        </div>
      )}
      <form className="row" onSubmit={create} style={{ marginBottom: 8 }}>
        <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="Token name, e.g. Claude Code on laptop" maxLength={60} />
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
