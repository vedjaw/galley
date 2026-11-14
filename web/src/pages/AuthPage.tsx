import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import type { User } from '../api.ts';
import { Brand } from '../components/ui.tsx';
import { useSession } from '../session.tsx';

export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const { user, setUser, registration, loading } = useSession();
  const [params] = useSearchParams();
  const invite = params.get('invite');
  // Signing in from an invite goes back to the invite so it can be accepted.
  const next = params.get('next') || (invite ? `/invite/${invite}` : '/');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [redirect, setRedirect] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [inviteEmail, setInviteEmail] = useState<string | null>(null);

  useEffect(() => {
    if (!invite) return;
    api
      .get<{ email: string }>(`/invites/${invite}`)
      .then(({ email }) => {
        setInviteEmail(email);
        setForm((current) => (current.email ? current : { ...current, email }));
      })
      .catch(() => {});
  }, [invite]);

  if (!loading && user) return <Navigate to={redirect ?? next} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (mode === 'signup') {
        const result = await api.post<{ user: User; projectId: string | null }>('/auth/signup', { ...form, invite });
        setRedirect(result.projectId ? `/project/${result.projectId}` : next);
        setUser(result.user);
      } else {
        const result = await api.post<{ user: User }>('/auth/login', { email: form.email, password: form.password });
        setRedirect(next);
        setUser(result.user);
      }
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value })),
  });
  const otherLink = mode === 'login' ? `/signup?${params.toString()}` : `/login?${params.toString()}`;

  return (
    <div className="auth-page">
      <div className="card auth-card">
        <Brand />
        <h1>{mode === 'login' ? 'Sign in' : 'Create your account'}</h1>
        <p className="muted">
          {mode === 'login' ? 'Collaborative LaTeX, with Claude Code edits you approve.' : invite ? 'You were invited to a project. Create an account to join it.' : 'Write LaTeX together and let Claude Code propose edits you approve.'}
        </p>
        {mode === 'signup' && registration === 'invite' && !invite && (
          <div className="notice notice-warning small">Sign-up on this server is by invitation only. Ask a project owner for an invite link.</div>
        )}
        <form onSubmit={submit}>
          {mode === 'signup' && (
            <label className="field">
              <span>Name</span>
              <input className="input" autoComplete="name" required {...field('name')} />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input className="input" type="email" autoComplete="email" required readOnly={mode === 'signup' && Boolean(inviteEmail)} {...field('email')} />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              className="input"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              minLength={mode === 'signup' ? 8 : undefined}
              required
              {...field('password')}
            />
          </label>
          {mode === 'login' && (
            <p className="small" style={{ margin: '-4px 0 12px', textAlign: 'right' }}>
              <Link to={`/forgot-password${form.email ? `?email=${encodeURIComponent(form.email)}` : ''}`}>Forgot password?</Link>
            </p>
          )}
          {error && <p className="error-text">{error}</p>}
          <button className="btn btn-primary btn-block" disabled={busy}>
            {mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <p className="muted small" style={{ marginTop: 16, marginBottom: 0 }}>
          {mode === 'login' ? 'New here? ' : 'Already have an account? '}
          <Link to={otherLink}>{mode === 'login' ? 'Create an account' : 'Sign in'}</Link>
        </p>
      </div>
    </div>
  );
}
