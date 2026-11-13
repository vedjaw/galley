import { Check, Copy, LogOut, Settings, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { errorMessage } from '../api.ts';
import { useSession } from '../session.tsx';

export function Modal(props: { title: ReactNode; icon?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const { onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`modal${props.wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-header">
          {props.icon}
          <h2>{props.title}</h2>
          <div className="spacer" />
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-footer">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** A one-field form in a modal, e.g. "New file" or "Rename". */
export function PromptDialog(props: {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  hint?: ReactNode;
  confirmLabel: string;
  onSubmit: (value: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(props.initial ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await props.onSubmit(value.trim());
      props.onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={props.title} onClose={props.onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span>{props.label}</span>
          <input
            className="input mono"
            autoFocus
            value={value}
            placeholder={props.placeholder}
            onChange={(event) => setValue(event.target.value)}
            onFocus={(event) => {
              const dot = event.target.value.lastIndexOf('.');
              const slash = event.target.value.lastIndexOf('/');
              event.target.setSelectionRange(slash + 1, dot > slash ? dot : event.target.value.length);
            }}
          />
        </label>
        {props.hint && <p className="muted small">{props.hint}</p>}
        {error && <p className="error-text">{error}</p>}
        <div className="row">
          <div className="spacer" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !value.trim()}>
            {props.confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function userColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 62% 46%)`;
}

export function Avatar({ id, name, size = 24 }: { id: string; name: string; size?: number }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('');
  return (
    <span className="avatar" title={name} style={{ background: userColor(id), width: size, height: size, fontSize: size * 0.42 }}>
      {initials || '?'}
    </span>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={label}
      title={label}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

export function CodeBlock({ children }: { children: string }) {
  return (
    <div className="code-block">
      {children}
      <CopyButton text={children} />
    </div>
  );
}

export function Brand() {
  return (
    <Link to="/" className="brand">
      <span className="brand-mark">G</span>
      Galley
    </Link>
  );
}

export function AppHeader() {
  const { user, logout } = useSession();
  const navigate = useNavigate();
  return (
    <header className="app-header">
      <Brand />
      <div className="spacer" />
      {user && (
        <>
          <Link to="/settings" className="btn btn-ghost">
            <Settings size={15} /> Settings
          </Link>
          <Avatar id={user.id} name={user.name} size={28} />
          <button
            className="icon-btn"
            title="Sign out"
            aria-label="Sign out"
            onClick={async () => {
              await logout();
              navigate('/login');
            }}
          >
            <LogOut size={15} />
          </button>
        </>
      )}
    </header>
  );
}
