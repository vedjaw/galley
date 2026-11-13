import { Link2, Trash2, UserPlus, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage } from '../api.ts';
import type { Invite, Member, Role } from '../api.ts';
import { Avatar, CopyButton, Modal } from '../components/ui.tsx';
import { useUser } from '../session.tsx';
import { useToast } from '../toasts.tsx';

interface Props {
  projectId: string;
  projectName: string;
  role: Role;
  /** Bumped when the server reports membership changes. */
  version: number;
  onClose: () => void;
  onLeft: () => void;
}

interface Members {
  owner: Member;
  members: Member[];
  invites: Invite[];
}

const inviteUrl = (token: string) => `${window.location.origin}/invite/${token}`;

export function ShareDialog({ projectId, projectName, role, version, onClose, onLeft }: Props) {
  const user = useUser();
  const notify = useToast();
  const [data, setData] = useState<Members | null>(null);
  const [email, setEmail] = useState('');
  const [newRole, setNewRole] = useState<'editor' | 'viewer'>('editor');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const isOwner = role === 'owner';

  const load = useCallback(() => api.get<Members>(`/projects/${projectId}/members`).then(setData), [projectId]);
  useEffect(() => {
    void load();
  }, [load, version]);

  async function run(action: () => Promise<unknown>, success?: string) {
    setError('');
    try {
      await action();
      if (success) notify(success, { tone: 'success' });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function invite(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ member?: Member; invite?: Invite }>(`/projects/${projectId}/members`, { email, role: newRole });
      if (result.member) notify(`${result.member.name} can now ${newRole === 'editor' ? 'edit' : 'view'} this project`, { tone: 'success' });
      if (result.invite) {
        await navigator.clipboard.writeText(inviteUrl(result.invite.token)).catch(() => {});
        notify(`${email} doesn’t have an account yet. Invite link copied: send it to them.`, { tone: 'success' });
      }
      setEmail('');
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const roleSelect = (value: Role, onChange: (role: 'editor' | 'viewer') => void, label: string) => (
    <select className="select" value={value} aria-label={label} onChange={(event) => onChange(event.target.value as 'editor' | 'viewer')}>
      <option value="editor">Can edit</option>
      <option value="viewer">Can view</option>
    </select>
  );

  return (
    <Modal title={`Share “${projectName}”`} icon={<Users size={18} />} onClose={onClose}>
      {isOwner && (
        <form onSubmit={invite} style={{ marginBottom: 6 }}>
          <div className="row">
            <input
              className="input"
              type="email"
              required
              autoFocus
              placeholder="Email address"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              aria-label="Email address to invite"
            />
            <select className="select" style={{ width: 120 }} value={newRole} onChange={(event) => setNewRole(event.target.value as 'editor' | 'viewer')} aria-label="Role">
              <option value="editor">Can edit</option>
              <option value="viewer">Can view</option>
            </select>
            <button className="btn btn-primary" disabled={busy || !email}>
              <UserPlus size={15} /> Add
            </button>
          </div>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            People who already have an account are added right away. Others get an invite link to send them.
          </p>
        </form>
      )}
      {error && <p className="error-text">{error}</p>}
      {data && (
        <>
          <div className="section-title">People with access</div>
          <div className="member-row">
            <Avatar id={data.owner.id} name={data.owner.name} size={30} />
            <div className="who">
              <div>
                {data.owner.name} {data.owner.id === user.id && <span className="faint">(you)</span>}
              </div>
              <div className="muted small">{data.owner.email}</div>
            </div>
            <span className="badge badge-accent">Owner</span>
          </div>
          {data.members.map((member) => (
            <div className="member-row" key={member.id}>
              <Avatar id={member.id} name={member.name} size={30} />
              <div className="who">
                <div>
                  {member.name} {member.id === user.id && <span className="faint">(you)</span>}
                </div>
                <div className="muted small">{member.email}</div>
              </div>
              {isOwner ? (
                <>
                  {roleSelect(member.role, (next) => run(() => api.patch(`/projects/${projectId}/members/${member.id}`, { role: next }), `${member.name} can now ${next === 'editor' ? 'edit' : 'only view'}`), `Role for ${member.name}`)}
                  <button
                    className="icon-btn"
                    title={`Remove ${member.name}`}
                    aria-label={`Remove ${member.name}`}
                    onClick={() => confirm(`Remove ${member.name} from this project?`) && run(() => api.delete(`/projects/${projectId}/members/${member.id}`), `${member.name} was removed`)}
                  >
                    <Trash2 size={15} />
                  </button>
                </>
              ) : (
                <span className="badge">{member.role === 'editor' ? 'Can edit' : 'Can view'}</span>
              )}
            </div>
          ))}
          {isOwner && data.invites.length > 0 && (
            <>
              <div className="section-title">Pending invites</div>
              {data.invites.map((item) => (
                <div className="member-row" key={item.id}>
                  <span className="avatar" style={{ background: 'var(--surface-3)', color: 'var(--text-muted)', width: 30, height: 30 }}>
                    <Link2 size={14} />
                  </span>
                  <div className="who">
                    <div>{item.email}</div>
                    <div className="muted small">Not signed up yet</div>
                  </div>
                  <CopyButton text={inviteUrl(item.token)} label="Copy invite link" />
                  {roleSelect(item.role, (next) => run(() => api.patch(`/projects/${projectId}/invites/${item.id}`, { role: next })), `Role for ${item.email}`)}
                  <button
                    className="icon-btn"
                    title="Revoke invite"
                    aria-label={`Revoke invite for ${item.email}`}
                    onClick={() => run(() => api.delete(`/projects/${projectId}/invites/${item.id}`), 'Invite revoked')}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </>
          )}
          {!isOwner && (
            <div className="row" style={{ marginTop: 16 }}>
              <span className="muted small spacer">Only the owner can change who has access.</span>
              <button
                className="btn btn-small"
                onClick={async () => {
                  if (!confirm('Leave this project? You will lose access until you are invited again.')) return;
                  await api.delete(`/projects/${projectId}/members/${user.id}`);
                  onLeft();
                }}
              >
                Leave project
              </button>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
