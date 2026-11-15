import { Check, MessageSquare, RotateCcw, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { errorMessage, timeAgo } from '../api.ts';
import type { CommentThread, Role, ThreadComment, User } from '../api.ts';
import { Avatar } from '../components/ui.tsx';

/** A selection waiting for its first comment. */
export interface CommentDraft {
  fileId: string;
  path: string;
  from: number;
  quote: string;
}

interface Props {
  threads: CommentThread[];
  /** Live line numbers from the open editor, fresher than the server's. */
  lines: Record<string, number>;
  draft: CommentDraft | null;
  activeId: string | null;
  activeFileId: string | null;
  user: User;
  role: Role;
  onSubmitDraft: (body: string) => Promise<void>;
  onCancelDraft: () => void;
  /** Posts a general comment, about the project as a whole rather than a passage. */
  onSubmitGeneral: (body: string) => Promise<void>;
  onSelect: (thread: CommentThread) => void;
  onReply: (thread: CommentThread, body: string) => Promise<void>;
  onResolve: (thread: CommentThread, resolved: boolean) => void;
  onDeleteThread: (thread: CommentThread) => void;
  onDeleteReply: (thread: CommentThread, comment: ThreadComment) => void;
  onClose: () => void;
}

const authorOf = (comment: ThreadComment) => (comment.client_label ? `${comment.client_label} (${comment.author_name})` : comment.author_name);

/** Posts on ⌘/Ctrl+Enter. */
const submitOnModEnter = (submit: () => void) => (event: KeyboardEvent) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    submit();
  }
};

export function CommentsPanel(props: Props) {
  const { threads, draft, activeId, activeFileId, user, role, onClose } = props;
  const [showResolved, setShowResolved] = useState(false);
  const resolvedCount = threads.filter((thread) => thread.resolved).length;
  // General comments first, then the open file's threads, then the rest, each group in the server's order (by path and position).
  const rank = (thread: CommentThread) => (thread.file_id === null ? 0 : thread.file_id === activeFileId ? 1 : 2);
  const visible = threads.filter((thread) => showResolved || !thread.resolved).sort((a, b) => rank(a) - rank(b));

  return (
    <aside className="review-drawer">
      <div className="pane-head">
        <MessageSquare size={15} style={{ color: 'var(--warning)' }} />
        <strong className="spacer">Comments</strong>
        {resolvedCount > 0 && (
          <button className="btn btn-ghost btn-small" onClick={() => setShowResolved((value) => !value)}>
            {showResolved ? 'Hide' : 'Show'} resolved ({resolvedCount})
          </button>
        )}
        <button className="icon-btn" onClick={onClose} aria-label="Close comments">
          <X size={15} />
        </button>
      </div>
      <div className="drawer-body">
        {draft ? (
          <Composer key={`${draft.fileId}:${draft.from}:${draft.quote}`} draft={draft} onSubmit={props.onSubmitDraft} onCancel={props.onCancelDraft} />
        ) : (
          <Composer draft={null} onSubmit={props.onSubmitGeneral} />
        )}
        {!draft && visible.length === 0 && (
          <div className="empty-state" style={{ padding: '32px 8px' }}>
            <MessageSquare size={26} />
            <div>No {resolvedCount ? 'open ' : ''}comments.</div>
            <div className="small">
              Write one above about the whole project, or select text in the editor and click Comment (⌘⌥M, or Ctrl+Alt+M). AI assistants can comment too.
            </div>
          </div>
        )}
        {visible.map((thread) => (
          <ThreadCard
            key={thread.id}
            thread={thread}
            active={thread.id === activeId}
            canResolve={role !== 'viewer' || thread.created_by === user.id}
            canDelete={(comment) => role === 'owner' || comment.author_id === user.id}
            {...props}
          />
        ))}
      </div>
    </aside>
  );
}

/** A comment on the selected passage (`draft`), or without one a general comment on the whole project. */
function Composer({ draft, onSubmit, onCancel }: { draft: CommentDraft | null; onSubmit: (body: string) => Promise<void>; onCancel?: () => void }) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    if (!body.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(body.trim());
      setBody('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={draft ? 'thread active' : 'thread'}>
      <span className="thread-location">{draft ? draft.path : 'General comment'}</span>
      {draft && <blockquote className="thread-quote">{draft.quote}</blockquote>}
      <textarea
        className="textarea"
        autoFocus={draft !== null}
        rows={draft ? undefined : 2}
        placeholder={draft ? 'Add a comment…' : 'Comment on the whole project…'}
        aria-label={draft ? 'Comment on the selected text' : 'Comment on the whole project'}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel?.();
          else submitOnModEnter(submit)(event);
        }}
      />
      {error && <p className="error-text">{error}</p>}
      {(draft || body.trim()) && (
        <div className="row">
          <span className="faint small spacer">⌘↩ to post</span>
          {onCancel && (
            <button className="btn btn-small" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button className="btn btn-small btn-primary" disabled={busy || !body.trim()} onClick={() => void submit()}>
            Comment
          </button>
        </div>
      )}
    </div>
  );
}

function ThreadCard(
  props: Props & {
    thread: CommentThread;
    active: boolean;
    canResolve: boolean;
    canDelete: (comment: ThreadComment) => boolean;
  },
) {
  const { thread, active, canResolve, canDelete } = props;
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);

  async function sendReply() {
    if (!reply.trim() || busy) return;
    setBusy(true);
    try {
      await props.onReply(thread, reply.trim());
      setReply('');
    } catch {
      // The page already reported the error; keep the text so it can be sent again.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`thread${active ? ' active' : ''}${thread.resolved ? ' resolved' : ''}`}>
      <div className="row">
        {thread.file_id === null ? (
          <span className="thread-location">General comment</span>
        ) : (
          <button className="thread-location" title="Show in the editor" onClick={() => props.onSelect(thread)}>
            {thread.path}
            {thread.detached ? '' : `:${props.lines[thread.id] ?? thread.line}`}
          </button>
        )}
        <div className="spacer" />
        {thread.resolved && <span className="badge badge-success">Resolved</span>}
        {canResolve && (
          <button
            className="icon-btn"
            title={thread.resolved ? 'Reopen thread' : 'Resolve thread'}
            aria-label={thread.resolved ? 'Reopen thread' : 'Resolve thread'}
            onClick={() => props.onResolve(thread, !thread.resolved)}
          >
            {thread.resolved ? <RotateCcw size={14} /> : <Check size={14} />}
          </button>
        )}
      </div>
      {thread.file_id !== null && (
        <blockquote className="thread-quote" onClick={() => props.onSelect(thread)}>
          {thread.quote}
        </blockquote>
      )}
      {thread.detached && <span className="muted small">The text this comment was on has been deleted.</span>}
      {thread.comments.map((comment, index) => (
        <div className="comment" key={comment.id}>
          <Avatar id={comment.author_id} name={comment.author_name} photo={comment.author_photo} size={22} />
          <div className="comment-meta">
            <strong>{authorOf(comment)}</strong> <span className="faint">{timeAgo(comment.created_at)}</span>
          </div>
          {canDelete(comment) ? (
            <button
              className="icon-btn"
              title={index === 0 ? 'Delete thread' : 'Delete reply'}
              aria-label={index === 0 ? 'Delete thread' : 'Delete reply'}
              onClick={() => (index === 0 ? props.onDeleteThread(thread) : props.onDeleteReply(thread, comment))}
            >
              <Trash2 size={13} />
            </button>
          ) : (
            <span />
          )}
          <div className="comment-body">{comment.body}</div>
        </div>
      ))}
      {thread.resolved && thread.resolved_by_name && (
        <span className="muted small">
          Resolved by {thread.resolved_by_name} · {timeAgo(thread.resolved_at)}
        </span>
      )}
      <div className="reply-row">
        <textarea
          className="textarea reply-input"
          rows={1}
          placeholder={thread.resolved ? 'Reply to reopen…' : 'Reply…'}
          value={reply}
          onChange={(event) => setReply(event.target.value)}
          onKeyDown={submitOnModEnter(() => void sendReply())}
        />
        {reply.trim() && (
          <button className="btn btn-small btn-primary" disabled={busy} onClick={() => void sendReply()}>
            Reply
          </button>
        )}
      </div>
    </div>
  );
}
