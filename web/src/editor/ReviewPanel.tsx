import { Check, FileMinus, FilePen, FilePlus, RotateCcw, Sparkles, Undo2, X } from 'lucide-react';
import { useState } from 'react';
import { timeAgo } from '../api.ts';
import type { Proposal } from '../api.ts';

interface Props {
  pending: Proposal[];
  history: Proposal[];
  canReview: boolean;
  onOpen: (proposal: Proposal) => void;
  onQuickAccept: (proposal: Proposal) => void;
  onQuickReject: (proposal: Proposal) => void;
  /** Undo an accepted change in the file. */
  onRevoke: (proposal: Proposal) => void;
  /** Put a rejected or revoked change back up for review. */
  onReopen: (proposal: Proposal) => void;
  onClose: () => void;
}

const KIND_ICON = { edit: FilePen, create: FilePlus, delete: FileMinus };
const KIND_LABEL = { edit: 'Edit', create: 'New file', delete: 'Delete file' };

export const authorLabel = (proposal: Proposal) =>
  proposal.client_label ? `${proposal.client_label} (${proposal.author_name})` : proposal.author_name;

const STATUS_BADGE: Record<Proposal['status'], string> = {
  pending: 'badge badge-ai',
  accepted: 'badge badge-success',
  rejected: 'badge badge-danger',
  withdrawn: 'badge',
  revoked: 'badge badge-warning',
};

const REVOKE_HINT = { edit: 'Undo this change in the file', create: 'Delete the file this change created', delete: 'Restore the file this change deleted' };

export function ReviewPanel({ pending, history, canReview, onOpen, onQuickAccept, onQuickReject, onRevoke, onReopen, onClose }: Props) {
  const [showHistory, setShowHistory] = useState(false);
  return (
    <aside className="review-drawer">
      <div className="pane-head">
        <Sparkles size={15} style={{ color: 'var(--ai)' }} />
        <strong className="spacer">Suggested changes</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close suggestions">
          <X size={15} />
        </button>
      </div>
      <div className="drawer-body">
        {pending.length === 0 && (
          <div className="empty-state" style={{ padding: '32px 8px' }}>
            <Sparkles size={26} />
            <div>No suggestions waiting.</div>
            <div className="small">Changes people suggest, and edits AI assistants make through Galley’s MCP server, appear here for review.</div>
          </div>
        )}
        {pending.map((proposal) => {
          const Icon = KIND_ICON[proposal.kind];
          return (
            <div className="suggestion" key={proposal.id}>
              <div className="row">
                <Icon size={15} style={{ color: 'var(--ai)', flexShrink: 0 }} />
                <span className="path spacer">{proposal.path}</span>
                <span className="diffstat">
                  <span className="add">+{proposal.added}</span> <span className="del">−{proposal.removed}</span>
                </span>
              </div>
              <div className="muted small">
                {KIND_LABEL[proposal.kind]} by {authorLabel(proposal)} · {timeAgo(proposal.updated_at)}
              </div>
              {proposal.summary && (
                <ul>
                  {proposal.summary.split('\n').map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
              <div className="row">
                <button className="btn btn-small btn-ai" onClick={() => onOpen(proposal)}>
                  Review
                </button>
                <div className="spacer" />
                {canReview && (
                  <>
                    <button className="btn btn-small" title="Reject the whole suggestion" onClick={() => onQuickReject(proposal)}>
                      <X size={13} /> Reject
                    </button>
                    <button className="btn btn-small btn-primary" title="Accept the whole suggestion" onClick={() => onQuickAccept(proposal)}>
                      <Check size={13} /> Accept
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
        {!canReview && pending.length > 0 && <p className="muted small">You have view-only access, so you can look at suggestions but not accept them.</p>}
        {history.length > 0 && (
          <>
            <button className="btn btn-ghost btn-small" onClick={() => setShowHistory((value) => !value)}>
              {showHistory ? 'Hide' : 'Show'} recent activity ({history.length})
            </button>
            {showHistory &&
              history.map((proposal) => {
                const reopenable = proposal.status === 'rejected' || proposal.status === 'revoked';
                return (
                  <div className="history-item" key={proposal.id}>
                    <div className="row">
                      <span className="mono spacer">{proposal.path}</span>
                      <span className={STATUS_BADGE[proposal.status]}>
                        {proposal.status === 'accepted' && !proposal.reviewer_name ? 'applied' : proposal.status}
                        {proposal.modified ? ' (partly)' : ''}
                      </span>
                    </div>
                    <span className="muted">
                      {KIND_LABEL[proposal.kind]} by {authorLabel(proposal)}
                      {proposal.reviewer_name ? ` · ${proposal.status === 'revoked' ? 'revoked' : 'reviewed'} by ${proposal.reviewer_name}` : ''} ·{' '}
                      {timeAgo(proposal.resolved_at)}
                    </span>
                    {proposal.review_note && proposal.reviewer_name && <span className="muted">“{proposal.review_note}”</span>}
                    {canReview && (proposal.revocable || reopenable) && (
                      <div className="row history-actions">
                        {proposal.revocable && (
                          <button className="btn btn-small" title={REVOKE_HINT[proposal.kind]} onClick={() => onRevoke(proposal)}>
                            <Undo2 size={13} /> Revoke
                          </button>
                        )}
                        {reopenable && (
                          <button className="btn btn-small" title="Put this suggestion back up for review, so it can still be accepted" onClick={() => onReopen(proposal)}>
                            <RotateCcw size={13} /> Reopen
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
          </>
        )}
      </div>
    </aside>
  );
}
