export type Role = 'owner' | 'editor' | 'viewer';
export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex';

export interface User {
  id: string;
  email: string;
  name: string;
  /** Version of the profile photo; null without one. */
  photo?: string | null;
  /** Listed in ADMIN_EMAILS on the server, so /admin is open to them. */
  admin?: boolean;
}

export interface Project {
  id: string;
  name: string;
  main_file: string;
  compiler: Compiler;
  ai_edit_mode: 'review' | 'direct';
  created_at: string;
  updated_at: string;
}

export interface ProjectListItem {
  id: string;
  name: string;
  role: Role;
  /** The first owner, and how many owners the project has. */
  owner_name: string;
  owners: number;
  pending_changes: number;
  people: number;
  updated_at: string;
}

export interface FileMeta {
  id: string;
  path: string;
  kind: 'text' | 'binary';
  size: number;
  updated_at: string;
}

export interface Diagnostic {
  severity: 'error' | 'warning' | 'typesetting';
  message: string;
  file?: string;
  line?: number;
  context?: string;
}

export interface Build {
  status: 'success' | 'error' | 'timeout' | 'unavailable';
  errors: Diagnostic[];
  warnings: Diagnostic[];
  typesetting: Diagnostic[];
  pages: number | null;
  mainFile: string | null;
  durationMs: number;
  hasPdf: boolean;
  compiledAt: string;
  compiledBy: string | null;
}

export interface Proposal {
  id: string;
  path: string;
  kind: 'edit' | 'create' | 'delete';
  status: 'pending' | 'accepted' | 'rejected' | 'withdrawn' | 'revoked';
  summary: string;
  author_id: string;
  author_name: string;
  client_label: string | null;
  /** Who made the latest decision: accepted, rejected or revoked it. */
  reviewer_name: string | null;
  review_note: string | null;
  modified: boolean;
  /** Accepted, and the server can undo it. */
  revocable: boolean;
  added: number;
  removed: number;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface ThreadComment {
  id: string;
  author_id: string;
  author_name: string;
  author_photo?: string | null;
  client_label: string | null;
  body: string;
  created_at: string;
}

export interface CommentThread {
  id: string;
  /** The file the thread is on, or null for a general comment on the whole project. */
  file_id: string | null;
  path: string | null;
  /** The passage as it read when the thread started (empty for a general comment). */
  quote: string;
  /** Base64 Yjs relative positions of the passage (null for a general comment). */
  anchor: { start: string; end: string } | null;
  /** Where the passage is in the shared document; `detached` once its text was deleted. */
  from: number;
  to: number;
  line: number;
  detached: boolean;
  created_by: string;
  resolved: boolean;
  resolved_by_name: string | null;
  resolved_at: string | null;
  created_at: string;
  comments: ThreadComment[];
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: Role;
  photo?: string | null;
}

export interface Invite {
  id: string;
  email: string;
  role: 'editor' | 'viewer';
  token: string;
  created_at: string;
  /** Whether someone already has an account with this email. */
  has_account?: boolean;
}

/** An invitation addressed to the signed-in account, waiting for an answer. */
export interface PendingInvitation {
  token: string;
  role: 'editor' | 'viewer';
  created_at: string;
  project_id: string;
  project_name: string;
  invited_by: string;
}

export interface ApiToken {
  id: string;
  name: string;
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob): Promise<T> {
  const headers: Record<string, string> = { 'X-Requested-With': 'galley' };
  let payload: BodyInit | undefined;
  if (raw) {
    headers['Content-Type'] = 'application/octet-stream';
    payload = raw;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`/api${path}`, { method, headers, body: payload, credentials: 'same-origin' });
  const data = response.headers.get('content-type')?.includes('json') ? await response.json() : null;
  if (!response.ok) throw new ApiError(response.status, data?.error ?? `Request failed (${response.status})`);
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
  upload: <T>(method: 'PUT' | 'POST', path: string, blob: Blob) => request<T>(method, path, undefined, blob),
};

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong');

export function timeAgo(value: string | null | undefined): string {
  if (!value) return '';
  const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(value).toLocaleDateString();
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
