import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useRef, useState } from 'react';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';
import type { CommentThread, User } from '../api.ts';
import { userColor } from '../components/ui.tsx';
import { commentAt, commentExtension, resolveAnchor, revealComment, setCommentRanges } from './comments.ts';
import type { Selection } from './comments.ts';
import { editorBase, latexAutocomplete, revealLine } from './latex.ts';

export interface Peer {
  id: string;
  name: string;
  color: string;
  photo?: string | null;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'denied';

interface Props {
  fileId: string;
  readOnly: boolean;
  user: User;
  /** Changing the nonce scrolls to the line, even when the line number repeats. */
  jump: { line: number; nonce: number } | null;
  getCitationKeys: () => string[];
  /** A plain click on a line (not a selection), used to show that line in the PDF. */
  onLineClick: (line: number) => void;
  onPeers: (peers: Peer[]) => void;
  onStatus: (status: ConnectionStatus) => void;
  /** Open comment threads on this file. Their passages are highlighted and follow edits. */
  comments: CommentThread[];
  activeCommentId: string | null;
  /** Changing the nonce scrolls to that thread's passage. */
  focusComment: { id: string; nonce: number } | null;
  onCommentClick: (threadId: string) => void;
  onCreateComment: (selection: Selection) => void;
  /** Current line of each highlighted thread, reported when edits move them. */
  onCommentLines: (lines: Record<string, number>) => void;
}

const collabUrl = () => `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/collab`;
const readOnlyExtension = (readOnly: boolean) => EditorState.readOnly.of(readOnly);

/** A collaborative CodeMirror editor bound to one file's Yjs document, with comment highlights. */
export function CodeEditor(props: Props) {
  const { fileId, readOnly, user, jump, comments, activeCommentId, focusComment } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const ydocRef = useRef<Y.Doc | null>(null);
  const editable = useRef(new Compartment());
  const syncedRef = useRef(false);
  const pendingJump = useRef<number | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const [synced, setSynced] = useState(false);
  const [denied, setDenied] = useState(false);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    syncedRef.current = false;
    setSynced(false);
    setDenied(false);
    const ydoc = new Y.Doc();
    ydocRef.current = ydoc;
    const ytext = ydoc.getText('content');
    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: `file:${fileId}`,
      document: ydoc,
      // The server authenticates with the session cookie; the provider still needs a token to send.
      token: 'session',
      onSynced: () => {
        syncedRef.current = true;
        setSynced(true);
        if (pendingJump.current !== null && viewRef.current) {
          revealLine(viewRef.current, pendingJump.current);
          pendingJump.current = null;
        }
      },
      onAuthenticationFailed: () => {
        setDenied(true);
        latest.current.onStatus('denied');
      },
      onStatus: ({ status }) => latest.current.onStatus(status as ConnectionStatus),
    });

    const awareness = provider.awareness!;
    const color = userColor(user.id);
    awareness.setLocalStateField('user', { id: user.id, name: user.name, photo: user.photo ?? null, color, colorLight: color.replace(')', ' / 0.22)') });
    const reportPeers = () => {
      const peers = new Map<string, Peer>();
      awareness.getStates().forEach((state, clientId) => {
        if (clientId !== awareness.clientID && state.user?.id && state.user.id !== user.id) peers.set(state.user.id, state.user);
      });
      latest.current.onPeers([...peers.values()]);
    };
    awareness.on('change', reportPeers);

    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc: ytext.toString(),
        extensions: [
          editorBase(),
          latexAutocomplete(() => latest.current.getCitationKeys()),
          keymap.of(yUndoManagerKeymap),
          yCollab(ytext, awareness, { undoManager: new Y.UndoManager(ytext) }),
          editable.current.of(readOnlyExtension(latest.current.readOnly)),
          // Viewers may comment too, so this works in read-only editors.
          commentExtension(
            (selection) => latest.current.onCreateComment(selection),
            (lines) => latest.current.onCommentLines(lines),
          ),
          EditorView.domEventHandlers({
            click: (event, view) => {
              if (event.button !== 0 || event.detail > 1 || !view.state.selection.main.empty) return false;
              const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (position === null) return false;
              latest.current.onLineClick(view.state.doc.lineAt(position).number);
              const thread = commentAt(view.state, position);
              if (thread) latest.current.onCommentClick(thread);
              return false;
            },
          }),
        ],
      }),
    });
    viewRef.current = view;

    return () => {
      awareness.off('change', reportPeers);
      latest.current.onPeers([]);
      latest.current.onCommentLines({});
      view.destroy();
      provider.destroy();
      ydoc.destroy();
      viewRef.current = null;
      ydocRef.current = null;
    };
  }, [fileId, user.id, user.name]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: editable.current.reconfigure(readOnlyExtension(readOnly)) });
  }, [readOnly]);

  // Place comment highlights from their Yjs anchors, which this editor's document shares with the server.
  useEffect(() => {
    const view = viewRef.current;
    const ydoc = ydocRef.current;
    if (!view || !ydoc || !synced) return;
    const length = view.state.doc.length;
    const ranges = comments.flatMap(({ id, anchor, from: knownFrom, to: knownTo }) => {
      if (!anchor) return [];
      const from = Math.min(resolveAnchor(ydoc, anchor.start) ?? knownFrom, length);
      const to = Math.min(resolveAnchor(ydoc, anchor.end) ?? knownTo, length);
      return [{ id, from, to: Math.max(from, to) }];
    });
    view.dispatch({ effects: setCommentRanges.of({ ranges, activeId: activeCommentId }) });
    if (pendingFocus.current && revealComment(view, pendingFocus.current)) pendingFocus.current = null;
  }, [comments, activeCommentId, synced]);

  useEffect(() => {
    if (!focusComment) return;
    if (!viewRef.current || !syncedRef.current || !revealComment(viewRef.current, focusComment.id)) pendingFocus.current = focusComment.id;
  }, [focusComment]);

  useEffect(() => {
    if (!jump) return;
    if (viewRef.current && syncedRef.current) revealLine(viewRef.current, jump.line);
    else pendingJump.current = jump.line;
  }, [jump]);

  return (
    <div className="editor-host" ref={hostRef}>
      {!synced && !denied && <div className="editor-overlay">Connecting…</div>}
      {denied && <div className="editor-overlay">You no longer have access to this file.</div>}
    </div>
  );
}
