import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import { Brand } from '../components/ui.tsx';
import { useSession } from '../session.tsx';

interface InviteInfo {
  projectName: string;
  invitedBy: string;
  role: 'editor' | 'viewer';
  email: string;
}

export function InvitePage() {
  const { token = '' } = useParams();
  const { user, loading } = useSession();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<InviteInfo>(`/invites/${token}`)
      .then(setInvite)
      .catch((err) => setError(errorMessage(err)));
  }, [token]);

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
            {user ? (
              <>
                <p className="small muted">You are signed in as {user.email}.</p>
                <button className="btn btn-primary btn-block" disabled={busy} onClick={accept}>
                  Join project
                </button>
              </>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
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
