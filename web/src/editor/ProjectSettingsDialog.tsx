import { Settings2 } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage } from '../api.ts';
import type { Compiler, FileMeta, Project, Role } from '../api.ts';
import { Modal } from '../components/ui.tsx';

interface Props {
  project: Project;
  role: Role;
  files: FileMeta[];
  onClose: () => void;
  onDeleted: () => void;
}

export function ProjectSettingsDialog({ project, role, files, onClose, onDeleted }: Props) {
  const isOwner = role === 'owner';
  const [form, setForm] = useState({ name: project.name, main_file: project.main_file, compiler: project.compiler, ai_edit_mode: project.ai_edit_mode });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const texFiles = files.filter((file) => /\.tex$/i.test(file.path)).map((file) => file.path);
  if (!texFiles.includes(form.main_file)) texFiles.unshift(form.main_file);

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const changes: Partial<typeof form> = {};
      for (const key of Object.keys(form) as (keyof typeof form)[]) {
        if (form[key] !== project[key] && (isOwner || key === 'main_file' || key === 'compiler')) Object.assign(changes, { [key]: form[key] });
      }
      if (Object.keys(changes).length) await api.patch(`/projects/${project.id}`, changes);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function remove() {
    if (prompt(`This permanently deletes “${project.name}” for everyone. Type the project name to confirm.`) !== project.name) return;
    await api.delete(`/projects/${project.id}`);
    onDeleted();
  }

  return (
    <Modal title="Project settings" icon={<Settings2 size={18} />} onClose={onClose}>
      <form onSubmit={save}>
        <label className="field">
          <span>Name</span>
          <input className="input" value={form.name} disabled={!isOwner} onChange={(event) => setForm({ ...form, name: event.target.value })} />
        </label>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <label className="field spacer">
            <span>Main document</span>
            <select className="select" value={form.main_file} onChange={(event) => setForm({ ...form, main_file: event.target.value })}>
              {texFiles.map((path) => (
                <option key={path}>{path}</option>
              ))}
            </select>
          </label>
          <label className="field spacer">
            <span>Compiler</span>
            <select className="select" value={form.compiler} onChange={(event) => setForm({ ...form, compiler: event.target.value as Compiler })}>
              <option value="pdflatex">pdfLaTeX</option>
              <option value="xelatex">XeLaTeX</option>
              <option value="lualatex">LuaLaTeX</option>
            </select>
          </label>
        </div>
        <div className="field">
          <span>Edits from AI assistants (MCP)</span>
          {(['review', 'direct'] as const).map((mode) => (
            <label key={mode} className={`radio-card${form.ai_edit_mode === mode ? ' selected' : ''}`}>
              <input
                type="radio"
                name="ai_edit_mode"
                disabled={!isOwner}
                checked={form.ai_edit_mode === mode}
                onChange={() => setForm({ ...form, ai_edit_mode: mode })}
              />
              <div>
                <div style={{ fontWeight: 600 }}>{mode === 'review' ? 'Hold for review (recommended)' : 'Apply immediately'}</div>
                <div className="muted small">
                  {mode === 'review'
                    ? 'Each change shows up here as a suggestion. Editors accept or reject it, hunk by hunk.'
                    : 'Changes land in the document right away. Approve them in the assistant’s own permission prompt instead.'}
                </div>
              </div>
            </label>
          ))}
          {!isOwner && <span className="muted small">Only an owner can change this.</span>}
        </div>
        {error && <p className="error-text">{error}</p>}
        <div className="row">
          {isOwner && (
            <button type="button" className="btn btn-ghost" style={{ color: 'var(--danger)' }} onClick={remove}>
              Delete project
            </button>
          )}
          <div className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || role === 'viewer'}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
