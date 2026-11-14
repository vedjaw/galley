import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import type { User } from '../api.ts';
import { Brand } from '../components/ui.tsx';
import { useSession } from '../session.tsx';

/** Asks for a password-reset link by email. */
export function ForgotPasswordPage() {
  const [params] = useSearchParams();
  const [email, setEmail] = useState(params.get('email') ?? '');
  const [result, setResult] = useState<{ mail: boolean } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      setResult(await api.post<{ mail: boolean }>('/auth/forgot', { email }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="card auth-card">
        <Brand />
        <h1>Reset your password</h1>
        {result ? (
          <p className="muted">
            {result.mail
              ? `If ${email} has an account, a link to choose a new password is on its way. It works for one hour; check your spam folder if it doesn’t arrive.`
              : 'Email isn’t set up on this server, so the reset link was written to the server log. Ask the person who runs this Galley server to send it to you.'}
          </p>
        ) : (
          <>
            <p className="muted">Enter the email you sign in with, and we’ll send you a link to choose a new password.</p>
            <form onSubmit={submit}>
              <label className="field">
                <span>Email</span>
                <input className="input" type="email" autoComplete="email" required autoFocus value={email} onChange={(event) => setEmail(event.target.value)} />
              </label>
              {error && <p className="error-text">{error}</p>}
              <button className="btn btn-primary btn-block" disabled={busy}>
                Send reset link
              </button>
            </form>
          </>
        )}
        <p className="muted small" style={{ marginTop: 16, marginBottom: 0 }}>
          <Link to="/login">Back to sign in</Link>
        </p>
      </div>
    </div>
  );
}

/** Chooses a new password from an emailed link (/reset-password?token=…), then signs in. */
export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const { setUser } = useSession();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { user } = await api.post<{ user: User }>('/auth/reset', { token, password });
      setUser(user);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="card auth-card">
        <Brand />
        <h1>Choose a new password</h1>
        {token ? (
          <>
            <p className="muted">This signs you out everywhere else.</p>
            <form onSubmit={submit}>
              <label className="field">
                <span>New password</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  autoFocus
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <p className="muted small" style={{ marginTop: 0 }}>At least 8 characters.</p>
              {error && <p className="error-text">{error}</p>}
              <button className="btn btn-primary btn-block" disabled={busy}>
                Save password and sign in
              </button>
            </form>
          </>
        ) : (
          <p className="error-text">This link is incomplete. Open the link from the email again, or ask for a new one.</p>
        )}
        <p className="muted small" style={{ marginTop: 16, marginBottom: 0 }}>
          <Link to="/forgot-password">Ask for a new link</Link>
        </p>
      </div>
    </div>
  );
}
