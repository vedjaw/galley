import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, errorMessage } from '../api.ts';
import type { Build, Project } from '../api.ts';
import { PdfViewer } from '../editor/PdfViewer.tsx';
import type { PdfHighlight } from '../editor/PdfViewer.tsx';
import type { PdfSelection } from '../editor/pdfSelection.ts';
import type { ClickedText } from '../editor/synctex.ts';

/** The channel a project's editor tabs and PDF tabs talk over. */
export const pdfChannelName = (projectId: string) => `galley:pdf:${projectId}`;

/** What a PDF tab and an editor tab of the same project send each other. */
export type PdfMessage =
  | { type: 'source'; page: number; x: number; y: number; clicked: ClickedText | null }
  | { type: 'comment'; selection: PdfSelection }
  | { type: 'source-shown' }
  | { type: 'highlight'; highlight: PdfHighlight };

/**
 * A project's PDF on a page of its own, for another tab or screen. A click in it opens that spot of the source in
 * the project's editor tab, and line clicks in the editor highlight the PDF here, as in the editor's own PDF pane.
 */
export function PdfPage() {
  const { projectId = '' } = useParams();
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<{ message: string; notFound: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [highlight, setHighlight] = useState<PdfHighlight | null>(null);
  const [noEditor, setNoEditor] = useState(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const answered = useRef(false);

  useEffect(() => {
    api
      .get<{ project: Project; build: Build | null }>(`/projects/${projectId}`)
      .then((data) => {
        setProject(data.project);
        document.title = `${data.project.name} (PDF) · Galley`;
        // Shows the PDF already built (once, however often this runs); new builds count up from there.
        if (data.build?.hasPdf) setVersion((value) => value || 1);
      })
      .catch((err) => setError({ message: errorMessage(err), notFound: err instanceof ApiError && err.status === 404 }));
  }, [projectId]);

  // Every new build replaces the PDF, as in the editor.
  useEffect(() => {
    const source = new EventSource(`/api/projects/${projectId}/events`);
    const on = (name: string, handler: (data: Record<string, any>) => void) =>
      source.addEventListener(name, (event) => handler(JSON.parse((event as MessageEvent).data || '{}')));
    on('compiled', (data) => data.hasPdf && setVersion((value) => value + 1));
    on('access', (data) => data.removed && setError({ message: 'You no longer have access to this project.', notFound: false }));
    return () => source.close();
  }, [projectId]);

  useEffect(() => {
    const bc = new BroadcastChannel(pdfChannelName(projectId));
    channel.current = bc;
    bc.onmessage = (event: MessageEvent<PdfMessage>) => {
      if (event.data.type === 'highlight') setHighlight({ ...event.data.highlight, nonce: Date.now() });
      if (event.data.type === 'source-shown') {
        answered.current = true;
        setNoEditor(false);
      }
    };
    return () => bc.close();
  }, [projectId]);

  function showInSource(page: number, x: number, y: number, clicked: ClickedText | null) {
    send({ type: 'source', page, x, y, clicked });
  }

  /** Sends a click or a selection to comment on to the editor tab, which does the rest and answers. */
  function send(message: PdfMessage) {
    answered.current = false;
    channel.current?.postMessage(message);
    // Brings the editor tab forward when it opened this one; some browsers do not allow it.
    window.opener?.focus();
    setTimeout(() => setNoEditor(!answered.current), 1000);
  }

  if (error) {
    return (
      <div className="page-loading">
        <div className="empty-state">
          {error.notFound ? (
            <>
              <h2>Project not found</h2>
              <p className="muted">No project at this link is open to you. Check the link, or ask the project’s owner to invite you.</p>
            </>
          ) : (
            <p className="error-text">{error.message}</p>
          )}
          <Link to="/" className="btn">
            Back to projects
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="pdf-standalone">
      {noEditor && (
        <div className="notice small">
          <span className="spacer">Clicks and comments here go to this project’s editor, but it isn’t open.</span>
          <Link to={`/project/${projectId}`} target={`galley-editor-${projectId}`} className="btn btn-small">
            Open the editor
          </Link>
        </div>
      )}
      <PdfViewer
        url={`/api/projects/${projectId}/output.pdf`}
        version={version}
        hasPdf={version > 0}
        busy={false}
        emptyMessage={project ? 'No PDF yet. Compile the project in the editor, and it appears here.' : 'Loading…'}
        highlight={highlight}
        onSyncClick={showInSource}
        onComment={(selection) => send({ type: 'comment', selection })}
      />
    </div>
  );
}
