import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import { Brand } from '../components/ui.tsx';
import { useSession } from '../session.tsx';

interface InviteInfo {
  projectName: string;
  invitedBy: string;
  role: 'editor' | 'viewer';
  /** For a signed-in visitor, whether the invite is for their address; null when signed out. */
  forYou: boolean | null;
}

export function InvitePage() {
  const { token = '' } = useParams();
  const { user, loading, logout } = useSession();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<InviteInfo>(`/invites/${token}`)
      .then(setInvite)
      .catch((err) => setError(errorMessage(err)));
  }, [token, user?.id]);

  async function accept() {
    setBusy(true);
    try {
      const { projectId } = await api.post<{ projectId: string }>(`/invites/${token}/accept`);
      navigate(`/project/${projectId}`, { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function decline() {
    setBusy(true);
    try {
      await api.post(`/invites/${token}/decline`);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  const query = new URLSearchParams({ invite: token }).toString();

  return (
    <div className="auth-page">
      <div className="card auth-card">
        <Brand />
        {error && <p className="error-text" style={{ marginTop: 20 }}>{error}</p>}
        {!invite && !error && <p className="muted" style={{ marginTop: 20 }}>Loading invite…</p>}
        {invite && !loading && (
          <>
            <h1>Join “{invite.projectName}”</h1>
            <p className="muted">
              {invite.invitedBy} invited you as {invite.role === 'editor' ? 'an editor' : 'a viewer'}.
            </p>
            {user && invite.forYou && (
              <>
                <p className="small muted">You are signed in as {user.email}.</p>
                <div style={{ display: 'grid', gap: 8 }}>
                  <button className="btn btn-primary btn-block" disabled={busy} onClick={accept}>
                    Join project
                  </button>
                  <button className="btn btn-block" disabled={busy} onClick={decline}>
                    Decline
                  </button>
                </div>
              </>
            )}
            {user && invite.forYou === false && (
              <>
                <div className="notice notice-warning small">
                  This invite isn’t for your account. Sign out, then sign in or create an account with the email address the invitation was sent to.
                </div>
                <button className="btn btn-block" style={{ marginTop: 12 }} onClick={() => void logout()}>
                  Sign out
                </button>
              </>
            )}
            {!user && (
              <div style={{ display: 'grid', gap: 8 }}>
                <p className="small muted" style={{ margin: 0 }}>
                  Use the email address the invitation was sent to.
                </p>
                <Link className="btn btn-primary btn-block" to={`/signup?${query}`}>
                  Create an account
                </Link>
                <Link className="btn btn-block" to={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}>
                  I already have an account
                </Link>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
