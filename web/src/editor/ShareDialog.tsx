import { Link2, Mail, Send, Trash2, UserPlus, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage } from '../api.ts';
import type { Invite, Member, Role } from '../api.ts';
import { Avatar, CopyButton, Modal } from '../components/ui.tsx';
import { useSession, useUser } from '../session.tsx';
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

/** What the owner can pass on after adding someone: the link, and whether Galley emailed it. */
interface Shared {
  email: string;
  link: string;
  /** The person already had access, so only their role changed. */
  roleChanged: boolean;
  hasAccount: boolean;
  emailed: boolean;
  emailError: string | null;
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
  const { mail } = useSession();
  const [shared, setShared] = useState<Shared | null>(null);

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

  /** Gives the person access (or an invite), then emails them the link or copies it for the owner to send. */
  async function add(send: boolean) {
    setBusy(true);
    setError('');
    setShared(null);
    try {
      const result = await api.post<{ member?: Member; invite?: Invite; link: string; emailed: boolean; emailError: string | null }>(
        `/projects/${projectId}/members`,
        { email, role: newRole, send },
      );
      if (!send && result.invite) await navigator.clipboard.writeText(result.link).catch(() => {});
      setShared({
        email,
        link: result.link,
        roleChanged: Boolean(result.member),
        hasAccount: Boolean(result.member || result.invite?.has_account),
        emailed: result.emailed,
        emailError: result.emailError,
      });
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
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void add(mail);
          }}
          style={{ marginBottom: 6 }}
        >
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
          </div>
          <div className="row" style={{ marginTop: 8, justifyContent: 'flex-end' }}>
            {mail ? (
              <>
                <button type="button" className="btn" disabled={busy || !email} onClick={() => void add(false)}>
                  <Link2 size={15} /> Copy link
                </button>
                <button className="btn btn-primary" disabled={busy || !email}>
                  <Send size={15} /> Email invite
                </button>
              </>
            ) : (
              <button className="btn btn-primary" disabled={busy || !email}>
                <UserPlus size={15} /> Add
              </button>
            )}
          </div>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            {mail
              ? 'Email invite sends them a link; Copy link gives you one to send yourself. They accept from the link, or from their Galley home page once signed in with that email.'
              : 'They accept from the link you send them, or from their Galley home page once signed in with that email. Email isn’t set up on this server.'}
          </p>
          {shared && (
            <div className="notice small" style={{ marginTop: 8, display: 'block' }}>
              <div>
                {shared.roleChanged
                  ? `${shared.email} already has access; their role is updated.`
                  : `${shared.email} is invited${shared.hasAccount ? '' : ' (they will create an account with this email)'}. ${
                      shared.emailed
                        ? 'Galley emailed them this link.'
                        : shared.emailError
                          ? `The email could not be sent (${shared.emailError}), so send them this link yourself.`
                          : 'The link is copied: send it to them.'
                    }`}
              </div>
              <div className="row" style={{ marginTop: 6 }}>
                <input className="input" style={{ flex: 1, minWidth: 0 }} readOnly value={shared.link} aria-label="Link to share" onFocus={(event) => event.currentTarget.select()} />
                <CopyButton text={shared.link} label="Copy" />
              </div>
            </div>
          )}
        </form>
      )}
      {error && <p className="error-text">{error}</p>}
      {data && (
        <>
          <div className="section-title">People with access</div>
          <div className="member-row">
            <Avatar id={data.owner.id} name={data.owner.name} photo={data.owner.photo} size={30} />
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
              <Avatar id={member.id} name={member.name} photo={member.photo} size={30} />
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
                    <div className="muted small">{item.has_account ? 'Waiting for them to accept' : 'Waiting for them to sign up and accept'}</div>
                  </div>
                  {mail && (
                    <button
                      className="icon-btn"
                      title="Email the invite again"
                      aria-label={`Email the invite to ${item.email} again`}
                      onClick={() => run(() => api.post(`/projects/${projectId}/invites/${item.id}/send`), `Invite emailed to ${item.email}`)}
                    >
                      <Mail size={15} />
                    </button>
                  )}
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
