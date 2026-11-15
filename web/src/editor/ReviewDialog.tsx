import { history, historyKeymap } from '@codemirror/commands';
import { getChunks, unifiedMergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { AlertTriangle, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, timeAgo } from '../api.ts';
import type { Proposal } from '../api.ts';
import { Modal } from '../components/ui.tsx';
import { editorBase } from './latex.ts';
import { authorLabel } from './ReviewPanel.tsx';

interface ReviewData {
  proposal: Proposal;
  current: string | null;
  proposed: string | null;
  conflict: boolean;
}

interface Props {
  projectId: string;
  proposalId: string;
  canReview: boolean;
  onClose: () => void;
  onResolved: (proposal: Proposal, accepted: boolean) => void;
}

/**
 * Shows a suggestion as an inline diff against the live file. Reviewers accept or reject each hunk (or edit the
 * text directly), then apply whatever is left; the server merges it with anything collaborators typed meanwhile.
 */
export function ReviewDialog({ projectId, proposalId, canReview, onClose, onResolved }: Props) {
  const [data, setData] = useState<ReviewData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [progress, setProgress] = useState({ remaining: 0, touched: false, empty: false });
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    api
      .get<ReviewData>(`/projects/${projectId}/proposals/${proposalId}`)
      .then(setData)
      .catch((err) => setError(errorMessage(err)));
  }, [projectId, proposalId]);

  const pending = data?.proposal.status === 'pending';
  const interactive = Boolean(canReview && pending);

  useEffect(() => {
    if (!data || data.proposal.kind === 'delete' || !hostRef.current) return;
    const original = data.current ?? '';
    const proposed = data.proposed ?? '';
    const report = (state: EditorState) => {
      const text = state.doc.toString();
      setProgress({ remaining: getChunks(state)?.chunks.length ?? 0, touched: text !== proposed, empty: text === original });
    };
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: proposed,
        extensions: [
          editorBase(),
          history(),
          keymap.of(historyKeymap),
          EditorState.readOnly.of(!interactive),
          unifiedMergeView({
            original,
            mergeControls: interactive,
            gutter: true,
            highlightChanges: true,
            collapseUnchanged: { margin: 3, minSize: 6 },
          }),
          EditorView.updateListener.of((update) => report(update.state)),
        ],
      }),
    });
    viewRef.current = view;
    report(view.state);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [data, interactive]);

  async function accept() {
    if (!data) return;
    setBusy(true);
    setError('');
    try {
      const body =
        data.proposal.kind === 'delete'
          ? {}
          : { content: viewRef.current?.state.doc.toString() ?? data.proposed, reviewedAgainst: data.current ?? undefined };
      const { proposal } = await api.post<{ proposal: Proposal }>(`/projects/${projectId}/proposals/${proposalId}/accept`, body);
      onResolved({ ...data.proposal, ...proposal }, true);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function reject() {
    if (!data) return;
    setBusy(true);
    setError('');
    try {
      const { proposal } = await api.post<{ proposal: Proposal }>(`/projects/${projectId}/proposals/${proposalId}/reject`, { note });
      onResolved({ ...data.proposal, ...proposal }, false);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  const proposal = data?.proposal;
  const footer = data && interactive && (
    <>
      {rejecting ? (
        <>
          <input
            className="input"
            autoFocus
            placeholder="Optional note for the author, e.g. “keep the original wording”"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && reject()}
          />
          <button className="btn" onClick={() => setRejecting(false)}>
            Back
          </button>
          <button className="btn btn-danger" disabled={busy} onClick={reject}>
            Reject suggestion
          </button>
        </>
      ) : (
        <>
          <span className="muted small spacer">
            {proposal!.kind === 'delete'
              ? 'Accepting deletes this file for everyone.'
              : progress.remaining > 0
                ? `${progress.remaining} change${progress.remaining === 1 ? '' : 's'} not yet reviewed. Applying keeps them.`
                : 'All changes reviewed.'}
          </span>
          <button className="btn" onClick={() => setRejecting(true)}>
            {proposal!.kind === 'delete' ? 'Keep file' : 'Reject all'}
          </button>
          <button className="btn btn-primary" disabled={busy || (proposal!.kind === 'edit' && progress.empty)} onClick={accept}>
            {proposal!.kind === 'delete' ? 'Delete file' : progress.touched ? 'Apply reviewed changes' : 'Accept all changes'}
          </button>
        </>
      )}
    </>
  );

  return (
    <Modal wide title={proposal ? proposal.path : 'Suggested change'} icon={<Sparkles size={18} style={{ color: 'var(--ai)' }} />} onClose={onClose} footer={footer || undefined}>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        {proposal && (
          <div className="review-meta">
            <span className="badge badge-ai">{proposal.kind === 'edit' ? 'Edit' : proposal.kind === 'create' ? 'New file' : 'Delete file'}</span>
            <span className="muted">
              by {authorLabel(proposal)} · {timeAgo(proposal.updated_at)}
            </span>
            {!pending && <span className="badge">{proposal.status}</span>}
            {proposal.summary && <span className="small">— {proposal.summary.split('\n').join(' · ')}</span>}
          </div>
        )}
        {data?.conflict && (
          <div className="notice notice-warning" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>
              {proposal?.kind === 'create'
                ? 'A file with this name was created after the suggestion was made. Accepting it will fail. Reject it, or rename the existing file first.'
                : 'This file changed in ways that overlap the suggestion, so it could not be merged automatically. The diff compares the suggestion with the current file: rejecting a hunk keeps the current text.'}
            </div>
          </div>
        )}
        {error && <p className="error-text">{error}</p>}
        {!data && !error && <p className="muted">Loading…</p>}
        {proposal?.kind === 'delete' && data && (
          <pre className="raw-log" style={{ maxHeight: 'none', flex: 1 }}>
            {data.current ?? '(file already deleted)'}
          </pre>
        )}
        {proposal && proposal.kind !== 'delete' && <div className="review-editor" ref={hostRef} style={{ flex: 1, minHeight: 0 }} />}
        {interactive && proposal?.kind !== 'delete' && (
          <p className="muted small" style={{ margin: '8px 0 0' }}>
            Use the Accept and Reject buttons on each change, or edit the text directly, then apply.
          </p>
        )}
      </div>
    </Modal>
  );
}
