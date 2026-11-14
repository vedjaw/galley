import crypto from 'node:crypto';
import type { Request } from 'express';
import { config } from './config.ts';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const newId = () => crypto.randomBytes(9).toString('base64url');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** The site's address for links in emails and MCP replies: PUBLIC_URL, or else the address the request came to. */
export const publicOrigin = (req: Request) => config.publicUrl ?? `${req.protocol}://${req.get('host')}`;

export function toBuffer(value: Uint8Array | null | undefined): Buffer | null {
  if (!value) return null;
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export function requireString(value: unknown, field: string, opts: { min?: number; max?: number } = {}): string {
  if (typeof value !== 'string') throw new HttpError(400, `${field} is required`);
  const trimmed = value.trim();
  if (trimmed.length < (opts.min ?? 1)) throw new HttpError(400, `${field} is required`);
  if (opts.max && trimmed.length > opts.max) throw new HttpError(400, `${field} is too long (max ${opts.max})`);
  return trimmed;
}

export function normalizeEmail(value: unknown): string {
  const email = requireString(value, 'Email', { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address');
  return email;
}

const INVALID_PATH_CHARS = /[\u0000-\u001f\u007f\\:*?"<>|]/;

/**
 * Validates a project-relative file path. Rejects traversal, absolute paths, hidden files
 * (which also blocks `.latexmkrc`) and `latexmkrc`, since latexmk would execute it as Perl.
 */
export function normalizePath(input: unknown): string {
  if (typeof input !== 'string') throw new HttpError(400, 'Path is required');
  const trimmed = input.trim().replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!trimmed) throw new HttpError(400, 'Path is required');
  if (trimmed.length > 300) throw new HttpError(400, 'Path is too long');
  if (INVALID_PATH_CHARS.test(trimmed)) throw new HttpError(400, `Path "${trimmed}" contains characters that are not allowed`);
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new HttpError(400, `Path "${trimmed}" is not valid`);
    if (part.startsWith('.')) throw new HttpError(400, 'File and folder names cannot start with "."');
  }
  if (parts.at(-1)!.toLowerCase() === 'latexmkrc') throw new HttpError(400, 'latexmkrc files are not allowed');
  return parts.join('/');
}

export const extensionOf = (path: string) => {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
};

const TEXT_EXTENSIONS = new Set([
  'tex', 'ltx', 'latex', 'bib', 'bbl', 'cls', 'sty', 'bst', 'bbx', 'cbx', 'lbx', 'dbx', 'def', 'cfg', 'clo', 'fd',
  'dtx', 'ins', 'ist', 'tikz', 'pgf', 'txt', 'md', 'csv', 'tsv', 'dat', 'json', 'yaml', 'yml', 'xml', 'lua', 'asy',
  'gnuplot', 'gp', 'r', 'py', 'm',
]);
const BINARY_EXTENSIONS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'eps', 'ps', 'svg', 'ttf', 'otf', 'woff', 'woff2',
  'pfb', 'zip', 'gz', 'tar', 'mp4', 'mov', 'docx', 'xlsx', 'pptx',
]);

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** Decides whether an uploaded file is edited as text (collaboratively) or stored as an opaque blob. */
export function isEditableText(path: string, data: Uint8Array): boolean {
  const ext = extensionOf(path);
  if (BINARY_EXTENSIONS.has(ext) || data.byteLength > MAX_TEXT_BYTES || data.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return false;
  }
  return TEXT_EXTENSIONS.has(ext) || ext === '' || data.byteLength < 256 * 1024;
}

export const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n');

const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', eps: 'application/postscript', txt: 'text/plain; charset=utf-8',
};

export function mimeTypeFor(path: string, isText: boolean): string {
  return MIME_TYPES[extensionOf(path)] ?? (isText ? 'text/plain; charset=utf-8' : 'application/octet-stream');
}
