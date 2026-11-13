import { FileArchive, FileText, Plus, Sparkles, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorMessage, timeAgo } from '../api.ts';
import type { Project, ProjectListItem } from '../api.ts';
import { AppHeader, Modal } from '../components/ui.tsx';

interface Template {
  id: string;
  label: string;
}

const ROLE_BADGE = { owner: 'badge badge-accent', editor: 'badge', viewer: 'badge' } as const;

export function Dashboard() {
  const [projects, setProjects] = useState<ProjectListItem[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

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
                <span className="muted hide-narrow">{project.role === 'owner' ? 'You' : project.owner_name}</span>
                <span className="muted hide-narrow">{timeAgo(project.updated_at)}</span>
              </Link>
            ))}
          </div>
        )}
        <div className="notice notice-ai" style={{ marginTop: 20 }}>
          <Sparkles size={18} style={{ flexShrink: 0, color: 'var(--ai)' }} />
          <div>
            <strong>Let Claude Code edit your projects.</strong> Connect any Claude Code session to Galley over MCP; its edits arrive as
            suggestions you accept or reject here. <Link to="/settings">Set it up in Settings</Link>.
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
