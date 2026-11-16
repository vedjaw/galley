import { ChevronLeft, FileArchive, File as FileIcon, Loader2, MessageSquare, PenLine, Play, Settings2, Share2, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, errorMessage, formatSize } from '../api.ts';
import type { Build, CommentThread, FileMeta, Project, Proposal, Role, ThreadComment } from '../api.ts';
import { Avatar, PromptDialog } from '../components/ui.tsx';
import { CodeEditor } from '../editor/CodeEditor.tsx';
import type { ConnectionStatus, Peer } from '../editor/CodeEditor.tsx';
import { CommentsPanel } from '../editor/CommentsPanel.tsx';
import type { CommentDraft } from '../editor/CommentsPanel.tsx';
import { CompileLog } from '../editor/CompileLog.tsx';
import { FileTree } from '../editor/FileTree.tsx';
import { citationKeys } from '../editor/latex.ts';
import { PdfViewer } from '../editor/PdfViewer.tsx';
import type { PdfHighlight } from '../editor/PdfViewer.tsx';
import { findSelectionInSource } from '../editor/pdfSelection.ts';
import type { PdfSelection } from '../editor/pdfSelection.ts';
import { findClickedText, parseSynctex, pdfToSource, refineLine, sourceToPdf } from '../editor/synctex.ts';
import type { ClickedText, Synctex } from '../editor/synctex.ts';
import { ProjectSettingsDialog } from '../editor/ProjectSettingsDialog.tsx';
import { ReviewDialog } from '../editor/ReviewDialog.tsx';
import { authorLabel, ReviewPanel } from '../editor/ReviewPanel.tsx';
import { ShareDialog } from '../editor/ShareDialog.tsx';
import { SuggestEditor } from '../editor/SuggestEditor.tsx';
import { pdfChannelName } from './PdfPage.tsx';
import type { PdfMessage } from './PdfPage.tsx';
import { useUser } from '../session.tsx';
import { useToast } from '../toasts.tsx';

type Dialog = { type: 'share' } | { type: 'settings' } | { type: 'new'; folder: string } | { type: 'rename'; file: FileMeta } | null;

interface ProjectData {
  project: Project;
  role: Role;
  files: FileMeta[];
  build: Build | null;
}

export function ProjectPage() {
  const { projectId = '' } = useParams();
  const user = useUser();
  const notify = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [project, setProject] = useState<Project | null>(null);
  const [role, setRole] = useState<Role>('viewer');
  const [files, setFiles] = useState<FileMeta[]>([]);
  const [build, setBuild] = useState<Build | null>(null);
  const [pdfVersion, setPdfVersion] = useState(0);
  const [compiling, setCompiling] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [pending, setPending] = useState<Proposal[]>([]);
  const [history, setHistory] = useState<Proposal[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [jump, setJump] = useState<{ line: number; nonce: number } | null>(null);
  const [pdfMark, setPdfMark] = useState<PdfHighlight | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  const [drawer, setDrawer] = useState<'suggestions' | 'comments' | null>(null);
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [focusComment, setFocusComment] = useState<{ id: string; nonce: number } | null>(null);
  const [commentLines, setCommentLines] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [membersVersion, setMembersVersion] = useState(0);
  const [loadError, setLoadError] = useState<{ message: string; notFound: boolean } | null>(null);
  /** Files open in suggesting mode: the text each started from, and whether it changed since. The text is in draftText. */
  const [drafts, setDrafts] = useState<Record<string, { base: string; dirty: boolean }>>({});
  const draftText = useRef(new Map<string, string>());
  const [sendingSuggestion, setSendingSuggestion] = useState(false);
  const [split, setSplit] = useState(() => Number(localStorage.getItem('galley:split')) || 0.5);
  const compilingRef = useRef(false);
  const lastCompiledAt = useRef<string | null>(null);
  const synctex = useRef<{ version: number; data: Promise<Synctex | null> } | null>(null);
  const bibKeys = useRef<string[]>([]);
  const panesRef = useRef<HTMLDivElement>(null);

  const canEdit = role !== 'viewer';
  const activeFile = files.find((file) => file.id === activeId) ?? null;
  const pendingPaths = useMemo(() => new Set(pending.map((proposal) => proposal.path)), [pending]);
  const activeSuggestion = activeFile ? pending.find((proposal) => proposal.path === activeFile.path) : undefined;
  const draft = activeFile ? drafts[activeFile.id] : undefined;
  const openThreads = threads.filter((thread) => !thread.resolved).length;
  const fileThreads = useMemo(() => threads.filter((thread) => thread.file_id !== null && thread.file_id === activeId && !thread.resolved), [threads, activeId]);

  const applyBuild = useCallback((next: Build | null) => {
    if (!next) return;
    setBuild(next);
    lastCompiledAt.current = next.compiledAt;
  }, []);

  const loadProject = useCallback(async () => {
    const data = await api.get<ProjectData>(`/projects/${projectId}`);
    setProject(data.project);
    setRole(data.role);
    setFiles(data.files);
    return data;
  }, [projectId]);

  const loadProposals = useCallback(async () => {
    const data = await api.get<{ pending: Proposal[]; history: Proposal[] }>(`/projects/${projectId}/proposals?history=1`);
    setPending(data.pending);
    setHistory(data.history);
  }, [projectId]);

  const loadComments = useCallback(async () => {
    setThreads((await api.get<{ threads: CommentThread[] }>(`/projects/${projectId}/comments`)).threads);
  }, [projectId]);

  const compile = useCallback(async () => {
    if (compilingRef.current) return;
    compilingRef.current = true;
    setCompiling(true);
    try {
      const result = await api.post<{ build: Build }>(`/projects/${projectId}/compile`);
      applyBuild(result.build);
      if (result.build.hasPdf) setPdfVersion((version) => version + 1);
      if (result.build.errors.length) setLogOpen(true);
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    } finally {
      compilingRef.current = false;
      setCompiling(false);
    }
  }, [projectId, notify, applyBuild]);

  useEffect(() => {
    let cancelled = false;
    loadProject()
      .then((data) => {
        if (cancelled) return;
        const remembered = localStorage.getItem(`galley:file:${projectId}`);
        const texts = data.files.filter((file) => file.kind === 'text');
        const initial = data.files.find((file) => file.id === remembered) ?? texts.find((file) => file.path === data.project.main_file) ?? texts[0] ?? data.files[0];
        setActiveId(initial?.id ?? null);
        applyBuild(data.build);
        if (data.build?.hasPdf) setPdfVersion((version) => version + 1);
        else void compile();
      })
      .catch((err) => setLoadError({ message: errorMessage(err), notFound: err instanceof ApiError && err.status === 404 }));
    // Without access these fail too; the project's own error above is what the page shows.
    loadProposals().catch(() => {});
    loadComments().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId, loadProject, loadProposals, loadComments, compile, applyBuild]);

  useEffect(() => {
    if (activeId) localStorage.setItem(`galley:file:${projectId}`, activeId);
  }, [activeId, projectId]);

  // The open file was deleted (possibly by someone else): fall back to the main file.
  useEffect(() => {
    if (!project || !files.length || files.some((file) => file.id === activeId)) return;
    setActiveId((files.find((file) => file.path === project.main_file) ?? files[0]).id);
  }, [files, activeId, project]);

  // Review links handed out by the MCP server look like /project/<id>?review=<proposal>.
  useEffect(() => {
    const id = searchParams.get('review');
    if (!id) return;
    setReviewId(id);
    setDrawer('suggestions');
    setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams]);

  // The PDF in its own tab (PdfPage) sends its clicks here to open the source, and gets this editor's line clicks back.
  const pdfChannel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const channel = new BroadcastChannel(pdfChannelName(projectId));
    pdfChannel.current = channel;
    channel.onmessage = (event: MessageEvent<PdfMessage>) => {
      const message = event.data;
      if (message.type === 'source') void showInSourceRef.current(message.page, message.x, message.y, message.clicked);
      else if (message.type === 'comment') void commentOnPdfRef.current(message.selection);
      else return;
      channel.postMessage({ type: 'source-shown' } satisfies PdfMessage);
    };
    return () => {
      channel.close();
      pdfChannel.current = null;
    };
  }, [projectId]);

  useEffect(() => {
    const source = new EventSource(`/api/projects/${projectId}/events`);
    const on = (name: string, handler: (data: Record<string, any>) => void) =>
      source.addEventListener(name, (event) => handler(JSON.parse((event as MessageEvent).data || '{}')));
    on('files', () => void loadProject());
    on('project', () => void loadProject());
    on('members', () => setMembersVersion((version) => version + 1));
    on('activity', (data) => data.message && notify(data.message));
    on('proposals', (data) => {
      void loadProposals();
      // Your own browser suggestions need no toast; an assistant's do, even though it acts as you.
      if (data.message && !(data.by === user.id && data.viaMcp === false)) {
        notify(data.message, {
          action: data.proposalId ? { label: 'Review', run: () => setReviewId(data.proposalId) } : undefined,
        });
      }
    });
    on('comments', (data) => {
      void loadComments();
      // Your own browser comments need no toast; an assistant's do, even though it acts as you.
      if (data.message && (data.viaMcp || data.by !== user.id)) {
        notify(data.message, { action: data.threadId ? { label: 'Show', run: () => showThreadRef.current(data.threadId) } : undefined });
      }
    });
    on('compiled', (data) => {
      if (compilingRef.current || data.compiledAt === lastCompiledAt.current) return;
      void api.get<ProjectData>(`/projects/${projectId}`).then((fresh) => applyBuild(fresh.build));
      if (data.hasPdf) setPdfVersion((version) => version + 1);
    });
    on('access', (data) => {
      if (data.removed) {
        notify('You no longer have access to this project', { tone: 'error' });
        navigate('/');
      } else {
        void loadProject();
        notify(
          data.role === 'owner'
            ? 'You are now an owner of this project'
            : data.role === 'viewer'
              ? 'You now have view-only access to this project'
              : 'You can now edit this project',
        );
      }
    });
    return () => source.close();
  }, [projectId, loadProject, loadProposals, loadComments, notify, navigate, applyBuild, user.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && (event.key === 's' || event.key === 'Enter')) {
        event.preventDefault();
        void compile();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [compile]);

  const bibSignature = files
    .filter((file) => file.path.endsWith('.bib'))
    .map((file) => `${file.id}@${file.updated_at}`)
    .join('|');
  useEffect(() => {
    const bibs = files.filter((file) => file.path.endsWith('.bib'));
    void Promise.all(bibs.map((file) => fetch(`/api/projects/${projectId}/files/${file.id}/raw`).then((r) => (r.ok ? r.text() : '')))).then(
      (texts) => (bibKeys.current = [...new Set(texts.flatMap(citationKeys))]),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bibSignature, projectId]);

  function openFile(file: FileMeta) {
    setJump(null);
    setActiveId(file.id);
  }

  function jumpTo(path: string | undefined, line: number) {
    const target = (path && files.find((file) => file.path === path)) || activeFile || files.find((file) => file.path === project?.main_file);
    if (!target || target.kind !== 'text') return;
    setActiveId(target.id);
    setJump({ line, nonce: Date.now() });
  }

  /** SyncTeX data for the PDF on screen, fetched on first use after each compile. */
  function loadSynctex(): Promise<Synctex | null> {
    if (synctex.current?.version !== pdfVersion) {
      const data = fetch(`/api/projects/${projectId}/output.synctex`)
        .then((response) => (response.ok ? response.text() : null))
        .then((text) => (text ? parseSynctex(text) : null))
        .catch(() => null);
      synctex.current = { version: pdfVersion, data };
    }
    return synctex.current.data;
  }

  async function showInPdf(path: string, line: number) {
    const sync = await loadSynctex();
    const target = sync && sourceToPdf(sync, path, line);
    if (!target) return;
    setPdfMark({ ...target, nonce: Date.now() });
    pdfChannel.current?.postMessage({ type: 'highlight', highlight: { ...target, nonce: Date.now() } } satisfies PdfMessage);
  }

  /** Opens the PDF in a tab of its own (reusing it when it is already open), still linked to this editor. */
  function popOutPdf() {
    window.open(`/project/${projectId}/pdf`, `galley-pdf-${projectId}`)?.focus();
  }

  const readText = (file: FileMeta): Promise<string | null> =>
    fetch(`/api/projects/${projectId}/files/${file.id}/raw`)
      .then((response) => (response.ok ? response.text() : null))
      .catch(() => null);

  async function showInSource(page: number, x: number, y: number, clicked: ClickedText | null) {
    const sync = await loadSynctex();
    const textFiles = files.filter((file) => file.kind === 'text');
    const byPath = new Map(textFiles.map((file) => [file.path, file]));
    // Bibliography entries are typeset from the generated .bbl file, which is not a project file.
    const location = sync && pdfToSource(sync, page, x, y, (path) => byPath.has(path) || path.endsWith('.bbl'));
    if (!location) return;
    if (location.file.endsWith('.bbl')) {
      // Open the clicked reference's entry in a .bib file, or else the line that includes the bibliography.
      if (clicked) {
        for (const bib of textFiles.filter((file) => file.path.endsWith('.bib'))) {
          const source = await readText(bib);
          const line = source === null ? null : findClickedText(source, clicked, 1);
          if (line) return jumpTo(bib.path, line);
        }
      }
      const main = project ? byPath.get(project.main_file) : undefined;
      const source = main ? await readText(main) : null;
      const line = source ? source.split('\n').findIndex((text) => /\\(bibliography|printbibliography)\b/.test(text)) + 1 : 0;
      if (main && line > 0) jumpTo(main.path, line);
      return;
    }
    // SyncTeX puts text from macro arguments and \title at the line where they end; the clicked words pin it down.
    const file = byPath.get(location.file);
    const source = clicked && file ? await readText(file) : null;
    jumpTo(location.file, source && clicked ? refineLine(source, location.line, clicked) : location.line);
  }

  /** Starts a comment on the source passage that text selected in the PDF was typeset from. */
  async function commentOnPdf({ page, x, y, text }: PdfSelection) {
    const sync = await loadSynctex();
    const byPath = new Map(files.filter((file) => file.kind === 'text').map((file) => [file.path, file]));
    const location = sync && pdfToSource(sync, page, x, y, (path) => byPath.has(path));
    const file = location ? byPath.get(location.file) : undefined;
    const source = file ? await readText(file) : null;
    const span = location && source !== null ? findSelectionInSource(source, text, location.line) : null;
    if (!file || source === null || !span) {
      notify('That text couldn’t be found in the source, so select it in the editor to comment on it.', { tone: 'error' });
      return;
    }
    jumpTo(file.path, source.slice(0, span.from).split('\n').length);
    setCommentDraft({ fileId: file.id, path: file.path, from: span.from, quote: source.slice(span.from, span.to) });
    setActiveThreadId(null);
    setDrawer('comments');
  }

  async function uploadFiles(list: File[], folder: string) {
    for (const file of list) {
      const path = folder ? `${folder}/${file.name}` : file.name;
      try {
        await api.upload('PUT', `/projects/${projectId}/upload?path=${encodeURIComponent(path)}`, file);
        notify(`Uploaded ${path}`, { tone: 'success' });
      } catch (err) {
        notify(`${path}: ${errorMessage(err)}`, { tone: 'error' });
      }
    }
    await loadProject();
  }

  async function deleteFile(file: FileMeta) {
    if (!confirm(`Delete ${file.path}? This cannot be undone.`)) return;
    try {
      await api.delete(`/projects/${projectId}/files/${file.id}`);
      await loadProject();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  async function setMainFile(file: FileMeta) {
    await api.patch(`/projects/${projectId}`, { main_file: file.path });
    await loadProject();
    notify(`${file.path} is now the main document`);
  }

  async function quickAccept(proposal: Proposal) {
    try {
      await api.post(`/projects/${projectId}/proposals/${proposal.id}/accept`);
      notify(`Applied the suggested changes to ${proposal.path}`, { tone: 'success' });
      await loadProposals();
      void compile();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error', action: { label: 'Review', run: () => setReviewId(proposal.id) } });
    }
  }

  async function quickReject(proposal: Proposal) {
    const note = prompt('Reject this suggestion? You can leave a note for its author (optional):', '');
    if (note === null) return;
    try {
      await api.post(`/projects/${projectId}/proposals/${proposal.id}/reject`, { note });
      await loadProposals();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  async function revoke(proposal: Proposal) {
    const question = {
      edit: `Undo the accepted change to ${proposal.path}? Edits made to the file since then are kept.`,
      create: `Delete ${proposal.path}, which this change created?`,
      delete: `Restore ${proposal.path}, which this change deleted?`,
    }[proposal.kind];
    if (!confirm(question)) return;
    try {
      await api.post(`/projects/${projectId}/proposals/${proposal.id}/revoke`);
      notify(`Revoked the change to ${proposal.path}`, { tone: 'success' });
      await loadProposals();
      void compile();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  async function reopen(proposal: Proposal) {
    try {
      await api.post(`/projects/${projectId}/proposals/${proposal.id}/reopen`);
      await loadProposals();
      setReviewId(proposal.id);
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  /** Opens a thread in the comments panel and scrolls the editor to its passage. */
  function showThread(id: string) {
    const thread = threads.find((item) => item.id === id);
    setDrawer('comments');
    setActiveThreadId(id);
    if (!thread || thread.detached || thread.file_id === null) return;
    // Resolved threads have no highlight, so go to their line instead.
    if (thread.resolved) return jumpTo(thread.path ?? undefined, thread.line);
    if (thread.file_id !== activeId) {
      setJump(null);
      setActiveId(thread.file_id);
    }
    setFocusComment({ id, nonce: Date.now() });
  }
  // Toasts outlive the render that created them, so they call the latest showThread.
  const showThreadRef = useRef(showThread);
  showThreadRef.current = showThread;
  const showInSourceRef = useRef(showInSource);
  showInSourceRef.current = showInSource;
  const commentOnPdfRef = useRef(commentOnPdf);
  commentOnPdfRef.current = commentOnPdf;

  async function submitComment(body: string) {
    if (!commentDraft) return;
    const { thread } = await api.post<{ thread: CommentThread }>(`/projects/${projectId}/comments`, {
      fileId: commentDraft.fileId,
      from: commentDraft.from,
      quote: commentDraft.quote,
      body,
    });
    setCommentDraft(null);
    setActiveThreadId(thread.id);
    await loadComments();
  }

  async function submitGeneralComment(body: string) {
    const { thread } = await api.post<{ thread: CommentThread }>(`/projects/${projectId}/comments`, { body });
    setActiveThreadId(thread.id);
    await loadComments();
  }

  /** Opens the file in suggesting mode, from the live text with your own pending suggestion for it applied. */
  async function startSuggesting(file: FileMeta) {
    try {
      const { text } = await api.get<{ text: string }>(`/projects/${projectId}/files/${file.id}/suggestion`);
      draftText.current.set(file.id, text);
      setDrafts((current) => ({ ...current, [file.id]: { base: text, dirty: false } }));
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    }
  }

  function updateDraft(fileId: string, text: string) {
    draftText.current.set(fileId, text);
    const started = drafts[fileId];
    if (started && started.dirty !== (text !== started.base)) setDrafts((current) => ({ ...current, [fileId]: { ...started, dirty: text !== started.base } }));
  }

  function closeDraft(fileId: string) {
    draftText.current.delete(fileId);
    setDrafts((current) => {
      const next = { ...current };
      delete next[fileId];
      return next;
    });
  }

  function discardSuggestion(fileId: string) {
    if (drafts[fileId]?.dirty && !confirm('Discard the changes you were suggesting to this file?')) return;
    closeDraft(fileId);
  }

  async function sendSuggestion(file: FileMeta) {
    const started = drafts[file.id];
    const content = draftText.current.get(file.id);
    if (!started || content === undefined) return;
    setSendingSuggestion(true);
    try {
      const result = await api.post<{ proposal: Proposal | null; note: string | null }>(`/projects/${projectId}/files/${file.id}/suggestion`, {
        base: started.base,
        content,
      });
      closeDraft(file.id);
      await loadProposals();
      const sent = result.proposal;
      notify(sent ? 'Suggestion sent. Anyone who can edit can accept or reject it under Suggestions.' : (result.note ?? 'There was nothing to suggest'), {
        tone: 'success',
        action: sent ? { label: 'Review', run: () => setReviewId(sent.id) } : undefined,
      });
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
    } finally {
      setSendingSuggestion(false);
    }
  }

  async function commentAction(run: () => Promise<unknown>) {
    try {
      await run();
      await loadComments();
    } catch (err) {
      notify(errorMessage(err), { tone: 'error' });
      throw err;
    }
  }

  const replyToThread = (thread: CommentThread, body: string) => commentAction(() => api.post(`/projects/${projectId}/comments/${thread.id}/replies`, { body }));
  const resolveThread = (thread: CommentThread, resolved: boolean) =>
    void commentAction(() => api.post(`/projects/${projectId}/comments/${thread.id}/resolve`, { resolved })).catch(() => {});

  function deleteThread(thread: CommentThread) {
    if (!confirm('Delete this comment thread, including its replies?')) return;
    void commentAction(() => api.delete(`/projects/${projectId}/comments/${thread.id}`)).catch(() => {});
  }

  function deleteReply(thread: CommentThread, comment: ThreadComment) {
    if (!confirm('Delete this reply?')) return;
    void commentAction(() => api.delete(`/projects/${projectId}/comments/${thread.id}/replies/${comment.id}`)).catch(() => {});
  }

  function startResize(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const handle = event.currentTarget;
    const bounds = panesRef.current!.getBoundingClientRect();
    let ratio = split;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    const onMove = (move: MouseEvent) => {
      ratio = Math.min(0.8, Math.max(0.2, (move.clientX - bounds.left) / bounds.width));
      setSplit(ratio);
    };
    const onUp = () => {
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      localStorage.setItem('galley:split', String(ratio));
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  if (!project) {
    return (
      <div className="page-loading">
        {loadError ? (
          <div className="empty-state">
            {loadError.notFound ? (
              <>
                <h2>Project not found</h2>
                <p className="muted">No project at this link is open to you. Check the link, or ask the project’s owner to invite you.</p>
              </>
            ) : (
              <p className="error-text">{loadError.message}</p>
            )}
            <Link to="/" className="btn">
              Back to projects
            </Link>
          </div>
        ) : (
          'Loading project…'
        )}
      </div>
    );
  }

  const emptyPdfMessage = compiling
    ? 'Compiling…'
    : build && !build.hasPdf
      ? 'No PDF yet. Fix the errors listed under the editor, then recompile.'
      : 'Recompile to see the PDF.';

  return (
    <div className="project-page">
      <header className="topbar">
        <Link to="/" className="icon-btn" title="All projects" aria-label="All projects">
          <ChevronLeft size={18} />
        </Link>
        <div className="project-title">
          <span>{project.name}</span>
          {role !== 'owner' && <span className="badge">{role === 'editor' ? 'Can edit' : 'View only'}</span>}
        </div>
        <div className="spacer" />
        <div className="presence" title={peers.map((peer) => peer.name).join(', ')}>
          {peers.map((peer) => (
            <Avatar key={peer.id} id={peer.id} name={peer.name} photo={peer.photo} />
          ))}
        </div>
        <button className={`btn ${pending.length ? 'btn-ai' : 'btn-ghost'}`} onClick={() => setDrawer((value) => (value === 'suggestions' ? null : 'suggestions'))}>
          <Sparkles size={15} /> Suggestions{pending.length ? ` (${pending.length})` : ''}
        </button>
        <button className="btn btn-ghost" onClick={() => setDrawer((value) => (value === 'comments' ? null : 'comments'))}>
          <MessageSquare size={15} /> Comments{openThreads ? ` (${openThreads})` : ''}
        </button>
        <button className="btn btn-ghost" onClick={() => setDialog({ type: 'share' })}>
          <Share2 size={15} /> Share
        </button>
        <span className="divider" />
        <a className="icon-btn" href={`/api/projects/${projectId}/download`} title="Download source (.zip)" aria-label="Download source">
          <FileArchive size={16} />
        </a>
        <button className="icon-btn" title="Project settings" aria-label="Project settings" onClick={() => setDialog({ type: 'settings' })}>
          <Settings2 size={16} />
        </button>
        <button className="btn btn-primary compile-btn" onClick={() => void compile()} disabled={compiling} title="Recompile (⌘S / Ctrl+S)">
          {compiling ? <Loader2 size={15} className="spin" /> : <Play size={15} />} {compiling ? 'Compiling…' : 'Recompile'}
        </button>
      </header>

      <div className="workspace">
        <FileTree
          files={files}
          activeId={activeId}
          mainFile={project.main_file}
          pendingPaths={pendingPaths}
          canEdit={canEdit}
          onOpen={openFile}
          onCreate={(folder) => setDialog({ type: 'new', folder })}
          onUpload={uploadFiles}
          onRename={(file) => setDialog({ type: 'rename', file })}
          onDelete={deleteFile}
          onSetMain={setMainFile}
        />
        <div className="panes" ref={panesRef}>
          <section className="editor-pane" style={{ width: `${split * 100}%` }}>
            <div className="pane-head">
              {activeFile?.kind === 'text' && !draft && <span className={`connection-dot ${connection}`} title={`Live sync: ${connection}`} />}
              <span className="path">{activeFile?.path ?? 'No file open'}</span>
              <div className="spacer" />
              {role === 'viewer' && activeFile?.kind === 'text' && <span className="badge">Read only</span>}
              {canEdit && activeFile?.kind === 'text' && !draft && (
                <button className="btn btn-ghost btn-small" title="Suggest changes for others to review, instead of editing the file" onClick={() => void startSuggesting(activeFile)}>
                  <PenLine size={14} /> Suggest changes
                </button>
              )}
            </div>
            {activeFile && draft && (
              <div className="suggestion-bar">
                <PenLine size={15} />
                <span className="spacer">Suggesting: edits apply only once sent and accepted.</span>
                <button className="btn btn-small" onClick={() => discardSuggestion(activeFile.id)}>
                  Discard
                </button>
                <button className="btn btn-small btn-ai" disabled={!draft.dirty || sendingSuggestion} onClick={() => void sendSuggestion(activeFile)}>
                  Send suggestion
                </button>
              </div>
            )}
            {activeSuggestion && !draft && (
              <div className="suggestion-bar">
                <Sparkles size={15} />
                <span className="spacer">{authorLabel(activeSuggestion)} suggested changes to this file</span>
                <button className="btn btn-small btn-ai" onClick={() => setReviewId(activeSuggestion.id)}>
                  Review
                </button>
              </div>
            )}
            {activeFile?.kind === 'text' && draft ? (
              <SuggestEditor
                key={`suggest:${activeFile.id}`}
                base={draft.base}
                initial={draftText.current.get(activeFile.id) ?? draft.base}
                getCitationKeys={() => bibKeys.current}
                onChange={(text) => updateDraft(activeFile.id, text)}
              />
            ) : activeFile?.kind === 'text' ? (
              <CodeEditor
                // Remount with a fresh Yjs document when edit rights change, so no edits the server refused linger locally.
                key={`${activeFile.id}:${canEdit}`}
                fileId={activeFile.id}
                readOnly={!canEdit}
                user={user}
                jump={jump}
                getCitationKeys={() => bibKeys.current}
                onLineClick={(line) => void showInPdf(activeFile.path, line)}
                onPeers={setPeers}
                onStatus={setConnection}
                comments={fileThreads}
                activeCommentId={activeThreadId}
                focusComment={focusComment}
                onCommentClick={(id) => {
                  setActiveThreadId(id);
                  setDrawer('comments');
                }}
                onCreateComment={(selection) => {
                  setCommentDraft({ fileId: activeFile.id, path: activeFile.path, from: selection.from, quote: selection.quote });
                  setActiveThreadId(null);
                  setDrawer('comments');
                }}
                onCommentLines={setCommentLines}
              />
            ) : activeFile ? (
              <BinaryPreview projectId={projectId} file={activeFile} />
            ) : (
              <div className="pdf-empty">This project has no files yet.</div>
            )}
            <CompileLog
              build={build}
              compiling={compiling}
              open={logOpen}
              onToggle={() => setLogOpen((value) => !value)}
              onJump={jumpTo}
              logUrl={`/api/projects/${projectId}/output.log`}
            />
          </section>
          <div className="splitter" onMouseDown={startResize} role="separator" aria-orientation="vertical" />
          <PdfViewer
            url={`/api/projects/${projectId}/output.pdf`}
            version={pdfVersion}
            hasPdf={pdfVersion > 0}
            busy={compiling}
            emptyMessage={emptyPdfMessage}
            highlight={pdfMark}
            onSyncClick={(page, x, y, clicked) => void showInSource(page, x, y, clicked)}
            onPopOut={popOutPdf}
            onComment={(selection) => void commentOnPdf(selection)}
          />
        </div>
        {drawer === 'suggestions' && (
          <ReviewPanel
            pending={pending}
            history={history}
            canReview={canEdit}
            onOpen={(proposal) => setReviewId(proposal.id)}
            onQuickAccept={quickAccept}
            onQuickReject={quickReject}
            onRevoke={revoke}
            onReopen={reopen}
            onClose={() => setDrawer(null)}
          />
        )}
        {drawer === 'comments' && (
          <CommentsPanel
            threads={threads}
            lines={commentLines}
            draft={commentDraft}
            activeId={activeThreadId}
            activeFileId={activeId}
            user={user}
            role={role}
            onSubmitDraft={submitComment}
            onCancelDraft={() => setCommentDraft(null)}
            onSubmitGeneral={submitGeneralComment}
            onSelect={(thread) => showThread(thread.id)}
            onReply={replyToThread}
            onResolve={resolveThread}
            onDeleteThread={deleteThread}
            onDeleteReply={deleteReply}
            onClose={() => {
              setDrawer(null);
              setCommentDraft(null);
              setActiveThreadId(null);
            }}
          />
        )}
      </div>

      {dialog?.type === 'share' && (
        <ShareDialog
          projectId={projectId}
          projectName={project.name}
          role={role}
          version={membersVersion}
          onClose={() => setDialog(null)}
          onLeft={() => navigate('/')}
        />
      )}
      {dialog?.type === 'settings' && (
        <ProjectSettingsDialog
          project={project}
          role={role}
          files={files}
          onClose={() => {
            setDialog(null);
            void loadProject();
          }}
          onDeleted={() => navigate('/')}
        />
      )}
      {dialog?.type === 'new' && (
        <PromptDialog
          title="New file"
          label="File path"
          initial={dialog.folder ? `${dialog.folder}/` : ''}
          placeholder="chapters/introduction.tex"
          hint="Use slashes to create folders, for example chapters/introduction.tex."
          confirmLabel="Create file"
          onSubmit={async (path) => {
            const { file } = await api.post<{ file: FileMeta }>(`/projects/${projectId}/files`, { path });
            await loadProject();
            openFile(file);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.type === 'rename' && (
        <PromptDialog
          title="Rename or move"
          label="New path"
          initial={dialog.file.path}
          confirmLabel="Rename"
          onSubmit={async (path) => {
            await api.patch(`/projects/${projectId}/files/${dialog.file.id}`, { path });
            await loadProject();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {reviewId && (
        <ReviewDialog
          projectId={projectId}
          proposalId={reviewId}
          canReview={canEdit}
          onClose={() => setReviewId(null)}
          onResolved={(proposal, accepted) => {
            setReviewId(null);
            void loadProposals();
            notify(accepted ? `Applied changes to ${proposal.path}` : `Rejected the suggestion for ${proposal.path}`, { tone: accepted ? 'success' : 'info' });
            if (accepted) void compile();
          }}
        />
      )}
    </div>
  );
}

function BinaryPreview({ projectId, file }: { projectId: string; file: FileMeta }) {
  const url = `/api/projects/${projectId}/files/${file.id}/raw`;
  const isImage = /\.(png|jpe?g|gif|webp)$/i.test(file.path);
  return (
    <div className="binary-preview">
      {isImage ? <img src={url} alt={file.path} /> : <FileIcon size={40} className="faint" />}
      <div className="muted">
        {file.path} · {formatSize(file.size)}
      </div>
      <div className="row">
        <a className="btn" href={url} target="_blank" rel="noreferrer">
          Open
        </a>
        <a className="btn" href={`${url}?download=1`}>
          Download
        </a>
      </div>
    </div>
  );
}
