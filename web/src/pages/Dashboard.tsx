import { FileArchive, FileText, Mail, Plus, Sparkles, Users } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api.ts';
import type { PendingInvitation, Project, ProjectListItem } from '../api.ts';
import { AppHeader, Modal } from '../components/ui.tsx';

interface Template {
  id: string;
  label: string;
}

const ROLE_BADGE = { owner: 'badge badge-accent', editor: 'badge', viewer: 'badge' } as const;

/** "You", "Olivia", or "You and 2 others" when a project has several owners. */
function ownerLabel(project: ProjectListItem): string {
  const first = project.role === 'owner' ? 'You' : project.owner_name;
  const others = project.owners - 1;
  return others > 0 ? `${first} and ${others} other${others === 1 ? '' : 's'}` : first;
}

export function Dashboard() {
  const [projects, setProjects] = useState<ProjectListItem[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [invitations, setInvitations] = useState<PendingInvitation[]>([]);
  const navigate = useNavigate();

  // Invitations show here too, so people can answer one even if its link was lost or never arrived.
  const loadInvitations = useCallback(
    () =>
      api
        .get<{ invites: PendingInvitation[] }>('/invites')
        .then((data) => setInvitations(data.invites))
        .catch(() => {}),
    [],
  );
  useEffect(() => {
    void loadInvitations();
  }, [loadInvitations]);

  async function answer(invitation: PendingInvitation, accept: boolean) {
    try {
      if (accept) {
        const { projectId } = await api.post<{ projectId: string }>(`/invites/${invitation.token}/accept`);
        navigate(`/project/${projectId}`);
      } else {
        await api.post(`/invites/${invitation.token}/decline`);
        await loadInvitations();
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  useEffect(() => {
    api
      .get<{ projects: ProjectListItem[]; templates: Template[] }>('/projects')
      .then((data) => {
        setProjects(data.projects);
        setTemplates(data.templates);
      })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  return (
    <>
      <AppHeader />
      <main className="page">
        <div className="dashboard-head">
          <h1>Projects</h1>
          <div className="spacer" />
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={16} /> New project
          </button>
        </div>
        {error && <p className="error-text">{error}</p>}
        {invitations.length > 0 && (
          <section className="card pending-invitations" aria-label="Pending invitations">
            <div className="section-title">Pending invitations</div>
            {invitations.map((invitation) => (
              <div className="pending-invitation" key={invitation.token}>
                <Mail size={16} className="muted" />
                <div className="pending-invitation-text">
                  <div className="pending-invitation-name">{invitation.project_name}</div>
                  <div className="muted small">
                    {invitation.invited_by} invited you to {invitation.role === 'editor' ? 'edit' : 'view'} · {timeAgo(invitation.created_at)}
                  </div>
                </div>
                <button className="btn btn-small" onClick={() => void answer(invitation, false)}>
                  Decline
                </button>
                <button className="btn btn-primary btn-small" onClick={() => void answer(invitation, true)}>
                  Accept
                </button>
              </div>
            ))}
          </section>
        )}
        {projects && projects.length === 0 && (
          <div className="card empty-state">
            <FileText size={32} />
            <h2>No projects yet</h2>
            <p>Start from a template or import an existing project (for example an Overleaf source .zip).</p>
            <button className="btn btn-primary" onClick={() => setCreating(true)}>
              <Plus size={16} /> New project
            </button>
          </div>
        )}
        {projects && projects.length > 0 && (
          <div className="card project-list">
            <div className="project-row project-list-head">
              <span>Name</span>
              <span>Your role</span>
              <span className="hide-narrow">Owner</span>
              <span className="hide-narrow">Last edited</span>
            </div>
            {projects.map((project) => (
              <Link key={project.id} to={`/project/${project.id}`} className="project-row">
                <span className="name">
                  <FileText size={16} className="faint" />
                  <span>{project.name}</span>
                  {project.pending_changes > 0 && (
                    <span className="badge badge-ai" title="Suggested changes waiting for review">
                      <Sparkles size={11} /> {project.pending_changes}
                    </span>
                  )}
                  {project.people > 1 && (
                    <span className="badge" title={`${project.people} people`}>
                      <Users size={11} /> {project.people}
                    </span>
                  )}
                </span>
                <span>
                  <span className={ROLE_BADGE[project.role]}>{project.role}</span>
                </span>
                <span className="muted hide-narrow">{ownerLabel(project)}</span>
                <span className="muted hide-narrow">{timeAgo(project.updated_at)}</span>
              </Link>
            ))}
          </div>
        )}
        <div className="notice notice-ai" style={{ marginTop: 20 }}>
          <Sparkles size={18} style={{ flexShrink: 0, color: 'var(--ai)' }} />
          <div>
            <strong>Let AI assistants edit your projects.</strong> Connect Claude Code, Gemini CLI, Codex or any other MCP client to Galley;
            their edits arrive as suggestions you accept or reject here. <Link to="/settings">Set it up in Settings</Link>.
          </div>
        </div>
      </main>
      {creating && <NewProjectDialog templates={templates} onClose={() => setCreating(false)} />}
    </>
  );
}

function NewProjectDialog({ templates, onClose }: { templates: Template[]; onClose: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('article');
  const [archive, setArchive] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { project } = archive
        ? await api.upload<{ project: Project }>('POST', `/projects/import?name=${encodeURIComponent(name)}`, archive)
        : await api.post<{ project: Project }>('/projects', { name, template });
      navigate(`/project/${project.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="New project" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span>Project name</span>
          <input className="input" autoFocus required value={name} onChange={(event) => setName(event.target.value)} placeholder="My paper" />
        </label>
        <div className="field">
          <span>Start from</span>
          {archive ? (
            <div className="notice">
              <FileArchive size={18} />
              <div className="spacer">{archive.name}</div>
              <button type="button" className="btn btn-small" onClick={() => setArchive(null)}>
                Use a template instead
              </button>
            </div>
          ) : (
            <div className="template-options">
              {templates.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`template-option${template === item.id ? ' selected' : ''}`}
                  onClick={() => setTemplate(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {!archive && (
          <p className="muted small">
            Or{' '}
            <a href="#import" onClick={(event) => (event.preventDefault(), fileInput.current?.click())}>
              import a .zip
            </a>{' '}
            of an existing project, such as Overleaf’s “Download source”.
          </p>
        )}
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            setArchive(file);
            if (!name) setName(file.name.replace(/\.zip$/i, ''));
          }}
        />
        {error && <p className="error-text">{error}</p>}
        <div className="row" style={{ marginTop: 8 }}>
          <div className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !name.trim()}>
            {archive ? 'Import project' : 'Create project'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
