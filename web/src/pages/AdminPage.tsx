import { Download, KeyRound, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { api, errorMessage, formatSize, timeAgo } from '../api.ts';
import { AppHeader, CopyButton } from '../components/ui.tsx';
import { useUser } from '../session.tsx';
import { useToast } from '../toasts.tsx';

interface Overview {
  users: { id: string; name: string; email: string; created_at: string; owns: number; projects: number; last_sign_in: string | null }[];
  projects: { id: string; name: string; created_at: string; updated_at: string; owners: string | null; people: number; files: number; size: number }[];
  invites: { id: string; email: string; role: string; created_at: string; project_name: string; invited_by: string }[];
}

/** Every user, project and pending invite on this server, for the people listed in ADMIN_EMAILS. */
export function AdminPage() {
  const user = useUser();
  const notify = useToast();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [resetLink, setResetLink] = useState<{ email: string; link: string } | null>(null);

  const load = useCallback(() => api.get<Overview>('/admin/overview').then(setData).catch((err) => setError(errorMessage(err))), []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!user.admin) return <Navigate to="/" replace />;

  async function run(question: string | null, action: () => Promise<unknown>, success: string) {
    if (question && !confirm(question)) return;
    try {
      await action();
      notify(success, { tone: 'success' });
      await load();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  async function sendReset(person: Overview['users'][number]) {
    try {
      const result = await api.post<{ emailed: boolean; link: string | null }>(`/admin/users/${person.id}/reset`);
      if (result.link) setResetLink({ email: person.email, link: result.link });
      else notify(`Reset link emailed to ${person.email}`, { tone: 'success' });
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  return (
    <>
      <AppHeader />
      <main className="page" style={{ maxWidth: 1100 }}>
        <h1 style={{ marginBottom: 20 }}>Admin</h1>
        {error && <p className="error-text">{error}</p>}
        {resetLink && (
          <div className="notice small" style={{ display: 'block', marginBottom: 16 }}>
            Email isn’t set up, so send {resetLink.email} this link yourself. It works once, for an hour.
            <div className="row" style={{ marginTop: 6 }}>
              <input className="input" style={{ flex: 1, minWidth: 0 }} readOnly value={resetLink.link} onFocus={(event) => event.currentTarget.select()} />
              <CopyButton text={resetLink.link} label="Copy" />
            </div>
          </div>
        )}
        {data && (
          <>
            <Section title={`Users (${data.users.length})`} head={['Name', 'Email', 'Projects', 'Joined', 'Last sign-in', '']}>
              {data.users.map((person) => (
                <tr key={person.id}>
                  <td>{person.name}</td>
                  <td>{person.email}</td>
                  <td>{person.projects} ({person.owns} owned)</td>
                  <td>{timeAgo(person.created_at)}</td>
                  <td>{person.last_sign_in ? timeAgo(person.last_sign_in) : 'Signed out'}</td>
                  <td className="actions">
                    <button className="icon-btn" title="Send a password-reset link" aria-label={`Send ${person.email} a password-reset link`} onClick={() => void sendReset(person)}>
                      <KeyRound size={15} />
                    </button>
                    {person.id !== user.id && (
                      <button
                        className="icon-btn"
                        title="Delete account"
                        aria-label={`Delete ${person.email}`}
                        onClick={() =>
                          void run(
                            `Delete ${person.name} (${person.email})? Projects only they own are deleted too. This can’t be undone.`,
                            () => api.delete(`/admin/users/${person.id}`),
                            `${person.email} was deleted`,
                          )
                        }
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </Section>
            <Section title={`Projects (${data.projects.length})`} head={['Name', 'Owners', 'People', 'Files', 'Last edited', '']}>
              {data.projects.map((project) => (
                <tr key={project.id}>
                  <td>{project.name}</td>
                  <td>{project.owners}</td>
                  <td>{project.people}</td>
                  <td>
                    {project.files} ({formatSize(project.size)})
                  </td>
                  <td>{timeAgo(project.updated_at)}</td>
                  <td className="actions">
                    <a className="icon-btn" title="Download as .zip" aria-label={`Download ${project.name}`} href={`/api/admin/projects/${project.id}/download`}>
                      <Download size={15} />
                    </a>
                    <button
                      className="icon-btn"
                      title="Delete project"
                      aria-label={`Delete ${project.name}`}
                      onClick={() =>
                        void run(
                          `Delete “${project.name}” and all its files for everyone? This can’t be undone.`,
                          () => api.delete(`/admin/projects/${project.id}`),
                          `“${project.name}” was deleted`,
                        )
                      }
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </Section>
            <Section title={`Pending invites (${data.invites.length})`} head={['Email', 'Project', 'Role', 'Invited by', 'Sent', '']}>
              {data.invites.map((invite) => (
                <tr key={invite.id}>
                  <td>{invite.email}</td>
                  <td>{invite.project_name}</td>
                  <td>{invite.role}</td>
                  <td>{invite.invited_by}</td>
                  <td>{timeAgo(invite.created_at)}</td>
                  <td className="actions">
                    <button
                      className="icon-btn"
                      title="Revoke invite"
                      aria-label={`Revoke the invite for ${invite.email}`}
                      onClick={() => void run(null, () => api.delete(`/admin/invites/${invite.id}`), 'Invite revoked')}
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </Section>
          </>
        )}
      </main>
    </>
  );
}

function Section({ title, head, children }: { title: string; head: string[]; children: ReactNode }) {
  return (
    <section className="card admin-section">
      <h2>{title}</h2>
      <div className="admin-scroll">
        <table className="admin-table">
          <thead>
            <tr>
              {head.map((label, index) => (
                <th key={index}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </section>
  );
}
