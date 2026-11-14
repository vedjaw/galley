import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import type { User } from '../api.ts';
import { Brand } from '../components/ui.tsx';
import { useSession } from '../session.tsx';

export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const { user, setUser, registration, loading } = useSession();
  const [params] = useSearchParams();
  // The invite travels as ?invite=, or inside ?next= when someone went to sign in first and then chose to sign up.
  const invite = params.get('invite') ?? params.get('next')?.match(/^\/invite\/([\w-]+)$/)?.[1] ?? null;
  // Signing in from an invite goes back to the invite so it can be accepted.
  const next = params.get('next') || (invite ? `/invite/${invite}` : '/');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  // Signing up takes two steps: the details, then the code emailed to the address. Signing in can use such a code
  // instead of the password, for when it is forgotten.
  const [codeSent, setCodeSent] = useState<{ mail: boolean } | null>(null);
  const [code, setCode] = useState('');
  const [redirect, setRedirect] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  if (!loading && user) return <Navigate to={redirect ?? next} replace />;

  async function requestCode() {
    // Asking for a sign-in code skips the form's own checks, so the email field checks itself.
    if (emailRef.current && !emailRef.current.reportValidity()) return;
    setBusy(true);
    setError('');
    try {
      setCodeSent(
        mode === 'signup'
          ? await api.post<{ mail: boolean }>('/auth/signup/code', { email: form.email, invite })
          : await api.post<{ mail: boolean }>('/auth/login/code', { email: form.email }),
      );
      setCode('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (mode === 'signup' && !codeSent) {
      await requestCode();
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (mode === 'signup') {
        const result = await api.post<{ user: User; projectId: string | null }>('/auth/signup', { ...form, invite, code });
        setRedirect(result.projectId ? `/project/${result.projectId}` : next);
        setUser(result.user);
      } else {
        const credentials = codeSent ? { email: form.email, code } : { email: form.email, password: form.password };
        const result = await api.post<{ user: User }>('/auth/login', credentials);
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
  const enteringCode = codeSent !== null;

  return (
    <div className="auth-page">
      <div className="card auth-card">
        <Brand />
        <h1>{enteringCode ? 'Check your email' : mode === 'login' ? 'Sign in' : 'Create your account'}</h1>
        {!enteringCode && (
          <p className="muted">
            {mode === 'login'
              ? 'Collaborative LaTeX, with Claude Code edits you approve.'
              : invite
                ? 'You were invited to a project. Create an account with the email address the invitation was sent to.'
                : 'Write LaTeX together and let Claude Code propose edits you approve.'}
          </p>
        )}
        {mode === 'signup' && registration === 'invite' && !invite && (
          <div className="notice notice-warning small">Sign-up on this server is by invitation only. Open the invite link you were sent.</div>
        )}
        <form onSubmit={submit}>
          {enteringCode ? (
            <>
              <p className="muted">
                {!codeSent.mail
                  ? 'Email isn’t set up on this server, so the code was written to the server log. Ask the person who runs this Galley server for it.'
                  : mode === 'signup'
                    ? `We emailed a 6-digit code to ${form.email}. It works for 15 minutes; check your spam folder if it doesn’t arrive.`
                    : `If ${form.email} has a Galley account, we emailed it a 6-digit code. It works for 15 minutes; check your spam folder if it doesn’t arrive.`}
              </p>
              <label className="field">
                <span>Code</span>
                <input
                  className="input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  autoFocus
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                />
              </label>
            </>
          ) : (
            <>
              {mode === 'signup' && (
                <label className="field">
                  <span>Name</span>
                  <input className="input" autoComplete="name" required {...field('name')} />
                </label>
              )}
              <label className="field">
                <span>Email</span>
                <input ref={emailRef} className="input" type="email" autoComplete="email" required {...field('email')} />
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
            </>
          )}
          {error && <p className="error-text">{error}</p>}
          <button className="btn btn-primary btn-block" disabled={busy}>
            {mode === 'login' ? 'Sign in' : enteringCode ? 'Create account' : 'Continue'}
          </button>
          {mode === 'login' && !enteringCode && (
            <button type="button" className="btn btn-block" style={{ marginTop: 8 }} disabled={busy} onClick={() => void requestCode()}>
              Email me a sign-in code
            </button>
          )}
        </form>
        {enteringCode ? (
          <p className="muted small" style={{ marginTop: 16, marginBottom: 0 }}>
            <button type="button" className="link-button" disabled={busy} onClick={() => void requestCode()}>
              Send a new code
            </button>
            {' · '}
            <button type="button" className="link-button" onClick={() => setCodeSent(null)}>
              {mode === 'login' ? 'Use your password instead' : 'Use a different email'}
            </button>
          </p>
        ) : (
          <p className="muted small" style={{ marginTop: 16, marginBottom: 0 }}>
            {mode === 'login' ? 'New here? ' : 'Already have an account? '}
            <Link to={otherLink}>{mode === 'login' ? 'Create an account' : 'Sign in'}</Link>
          </p>
        )}
      </div>
    </div>
  );
}
