import { Camera, ImageOff, KeyRound, LogOut, Settings, Shield, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../api.ts';
import type { ProjectListItem, User } from '../api.ts';
import { useSession } from '../session.tsx';
import { useToast } from '../toasts.tsx';
import { Avatar, Modal } from './ui.tsx';

/** Crops a picture to a centred square and shrinks it, which also drops metadata such as the GPS location. */
async function squarePhoto(file: File, size: number): Promise<Blob> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('That file is not an image this browser can read');
  });
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, size, size);
  context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not process that image'))), 'image/jpeg', 0.9),
  );
}

/** The signed-in person's photo in the header, opening a menu for their account. */
export function ProfileMenu() {
  const { user, setUser, logout } = useSession();
  const navigate = useNavigate();
  const notify = useToast();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<'password' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!user) return null;

  async function changePhoto(file: File) {
    setBusy(true);
    try {
      const { user: next } = await api.upload<{ user: User }>('PUT', '/auth/me/photo', await squarePhoto(file, 256));
      setUser(next);
      notify('Profile photo updated', { tone: 'success' });
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function removePhoto() {
    try {
      const { user: next } = await api.delete<{ user: User }>('/auth/me/photo');
      setUser(next);
      notify('Profile photo removed', { tone: 'success' });
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  const choose = (action: () => unknown) => () => {
    setOpen(false);
    void action();
  };

  return (
    <div className="profile-menu" ref={rootRef}>
      <button className="profile-button" aria-label="Your account" aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => setOpen((value) => !value)}>
        <Avatar id={user.id} name={user.name} photo={user.photo} size={30} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-profile">
            <Avatar id={user.id} name={user.name} photo={user.photo} size={44} />
            <div className="menu-profile-text">
              <div className="menu-name">{user.name}</div>
              <div className="muted small">{user.email}</div>
            </div>
          </div>
          <div className="menu-sep" />
          <button role="menuitem" onClick={choose(() => fileRef.current?.click())}>
            <Camera size={15} /> {user.photo ? 'Change photo' : 'Add a photo'}
          </button>
          {user.photo && (
            <button role="menuitem" onClick={choose(removePhoto)}>
              <ImageOff size={15} /> Remove photo
            </button>
          )}
          <button role="menuitem" onClick={choose(() => setDialog('password'))}>
            <KeyRound size={15} /> Change password
          </button>
          <Link role="menuitem" to="/settings" onClick={() => setOpen(false)}>
            <Settings size={15} /> Settings
          </Link>
          {user.admin && (
            <Link role="menuitem" to="/admin" onClick={() => setOpen(false)}>
              <Shield size={15} /> Admin
            </Link>
          )}
          <button
            role="menuitem"
            onClick={choose(async () => {
              await logout();
              navigate('/login');
            })}
          >
            <LogOut size={15} /> Sign out
          </button>
          <div className="menu-sep" />
          <button role="menuitem" className="menu-danger" onClick={choose(() => setDialog('delete'))}>
            <Trash2 size={15} /> Delete account
          </button>
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void changePhoto(file);
        }}
      />
      {dialog === 'password' && <ChangePasswordDialog email={user.email} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && <DeleteAccountDialog onClose={() => setDialog(null)} />}
    </div>
  );
}

function ChangePasswordDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const notify = useToast();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.patch('/auth/me', form);
      notify('Password changed', { tone: 'success' });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function emailResetLink() {
    try {
      const result = await api.post<{ mail: boolean }>('/auth/forgot', { email });
      notify(
        result.mail ? `A link to choose a new password is on its way to ${email}` : 'Email isn’t set up on this server, so the reset link was written to the server log',
        { tone: result.mail ? 'success' : 'error' },
      );
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <Modal title="Change password" icon={<KeyRound size={18} />} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span>Current password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            value={form.currentPassword}
            onChange={(event) => setForm({ ...form, currentPassword: event.target.value })}
          />
        </label>
        <label className="field">
          <span>New password</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            minLength={8}
            required
            value={form.newPassword}
            onChange={(event) => setForm({ ...form, newPassword: event.target.value })}
          />
        </label>
        <p className="muted small" style={{ marginTop: 0 }}>At least 8 characters.</p>
        {error && <p className="error-text">{error}</p>}
        <div className="row">
          <button type="button" className="btn btn-ghost btn-small" onClick={emailResetLink}>
            Forgot it? Email me a reset link
          </button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy}>
            Change password
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const { setUser } = useSession();
  const navigate = useNavigate();
  const notify = useToast();
  // Projects only this account owns are deleted with it; co-owned ones stay with their other owners.
  const [owned, setOwned] = useState<{ deleted: string[]; kept: string[] } | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<{ projects: ProjectListItem[] }>('/projects')
      .then(({ projects }) => {
        const mine = projects.filter((project) => project.role === 'owner');
        const names = (sole: boolean) => mine.filter((project) => (project.owners === 1) === sole).map((project) => project.name);
        setOwned({ deleted: names(true), kept: names(false) });
      })
      .catch(() => setOwned({ deleted: [], kept: [] }));
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/auth/me/delete', { password });
      setUser(null);
      notify('Your account was deleted');
      navigate('/login', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Delete your account" icon={<Trash2 size={18} />} onClose={onClose}>
      <form onSubmit={submit}>
        <p style={{ marginTop: 0 }}>This can’t be undone. Along with your account, Galley deletes:</p>
        <ul className="small" style={{ paddingLeft: 18 }}>
          {owned && owned.deleted.length > 0 && (
            <li>
              The {owned.deleted.length === 1 ? 'project' : `${owned.deleted.length} projects`} only you own ({owned.deleted.join(', ')}) with all their
              files. Everyone you shared {owned.deleted.length === 1 ? 'it' : 'them'} with loses {owned.deleted.length === 1 ? 'it' : 'them'} too.
            </li>
          )}
          <li>Your comments, and suggestions made through your account, in other people’s projects.</li>
        </ul>
        <p className="muted small">
          {owned && owned.kept.length > 0 && `Projects you own with others (${owned.kept.join(', ')}) stay with the other owners. `}
          Projects other people shared with you stay with them.
        </p>
        <label className="field">
          <span>Your password</span>
          <input className="input" type="password" autoComplete="current-password" required autoFocus value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        {error && <p className="error-text">{error}</p>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-danger" disabled={busy || owned === null}>
            Delete my account
          </button>
        </div>
      </form>
    </Modal>
  );
}
