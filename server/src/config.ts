import os from 'node:os';
import path from 'node:path';

function int(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const rootDir = path.resolve(import.meta.dirname, '..', '..');

// Optional local settings (.env next to package.json). Variables already set in the
// environment win; the Docker image ships without the file.
try {
  process.loadEnvFile(path.join(rootDir, '.env'));
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}

const isProduction = process.env.NODE_ENV === 'production';

export const config = {
  isProduction,
  port: int('PORT', 3000),
  /** Only this machine by default; the Docker image listens on all interfaces. */
  host: process.env.HOST ?? '127.0.0.1',
  /** Public origin used in links handed to MCP clients. Falls back to the request's Host header. */
  publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null,
  rootDir,
  webDir: path.join(rootDir, 'web'),
  dataDir: path.resolve(process.env.DATA_DIR ?? path.join(rootDir, 'data')),
  /** Postgres connection string. When unset, an embedded PGlite database is stored in DATA_DIR. */
  databaseUrl: process.env.DATABASE_URL || null,
  /** 'open': anyone can sign up. 'invite': only the first user and people holding an invite link. */
  registration: process.env.REGISTRATION === 'invite' ? 'invite' : 'open',
  /** Accounts that may open /admin, by email (comma-separated in ADMIN_EMAILS). */
  adminEmails: (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
  sessionDays: int('SESSION_DAYS', 30),
  trustProxy: process.env.TRUST_PROXY ?? (isProduction ? '1' : 'loopback'),
  maxUploadBytes: int('MAX_UPLOAD_MB', 25) * 1024 * 1024,
  /** SMTP for share invites and password resets (see mail.ts); null when not set up. */
  mail:
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD
      ? {
          host: process.env.SMTP_HOST,
          port: int('SMTP_PORT', 465),
          user: process.env.SMTP_USER,
          password: process.env.SMTP_PASSWORD,
          from: process.env.MAIL_FROM || `Galley <${process.env.SMTP_USER}>`,
        }
      : null,
  compile: {
    timeoutMs: int('COMPILE_TIMEOUT_MS', 90_000),
    concurrency: Math.max(1, int('COMPILE_CONCURRENCY', 2)),
    workDir: path.resolve(process.env.COMPILE_DIR ?? path.join(os.tmpdir(), 'galley-compile')),
    /** When the server runs as root (the Docker image), each compile runs as its own uid from [base, base + 1000). */
    uidBase: int('COMPILE_UID_BASE', 61000),
  },
} as const;
