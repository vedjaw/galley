import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { config } from './config.ts';

interface Driver {
  kind: 'postgres' | 'pglite';
  query(sql: string, params: unknown[]): Promise<any[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Profile photo (a small square image) and when it last changed, which versions its URL.
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_type TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_updated_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  main_file TEXT NOT NULL DEFAULT 'main.tex',
  compiler TEXT NOT NULL DEFAULT 'pdflatex',
  ai_edit_mode TEXT NOT NULL DEFAULT 'review',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_user_idx ON project_members(user_id);
-- Owners are members with the role 'owner', so a project can have several. Projects made before that kept their
-- one owner in projects.owner_id: move each over (joining when the project was made) and drop the column.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'projects' AND column_name = 'owner_id') THEN
    INSERT INTO project_members (project_id, user_id, role, created_at)
      SELECT id, owner_id, 'owner', created_at FROM projects
      ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'owner';
    ALTER TABLE projects DROP COLUMN owner_id;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, email)
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT,
  ydoc BYTEA,
  data BYTEA,
  size INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id TEXT,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  base_content TEXT,
  proposed_content TEXT,
  summary TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_label TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  modified BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS proposals_project_status_idx ON proposals(project_id, status);
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS applied_before TEXT;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS applied_after TEXT;
CREATE TABLE IF NOT EXISTS comment_threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  quote TEXT NOT NULL,
  anchor_start BYTEA NOT NULL,
  anchor_end BYTEA NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comment_threads_project_idx ON comment_threads(project_id);
-- A thread without a file is a general comment on the whole project, with no passage to anchor to.
ALTER TABLE comment_threads ALTER COLUMN file_id DROP NOT NULL;
ALTER TABLE comment_threads ALTER COLUMN anchor_start DROP NOT NULL;
ALTER TABLE comment_threads ALTER COLUMN anchor_end DROP NOT NULL;
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_label TEXT,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_thread_idx ON comments(thread_id);
-- Codes emailed at sign-up, proving the person can read mail at the address before an account is made for it.
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One-time codes for signing in without the password, by email; only a hash of each is stored.
CREATE TABLE IF NOT EXISTS login_codes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One-time password-reset links; only a hash of each token is stored.
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

let driver: Driver | null = null;

function active(): Driver {
  if (!driver) throw new Error('Database not initialised');
  return driver;
}

export const db = {
  async query<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return active().query(sql, params);
  },
  async one<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await active().query(sql, params);
    return (rows[0] as T | undefined) ?? null;
  },
  get kind() {
    return active().kind;
  },
};

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The embedded database must only be open in one process; two servers sharing it would corrupt it. */
function lockDataDir(dir: string): () => void {
  const lockFile = path.join(dir, 'galley.pid');
  const holder = Number(fs.existsSync(lockFile) ? fs.readFileSync(lockFile, 'utf8') : 0);
  if (holder && holder !== process.pid && isRunning(holder)) {
    throw new Error(`Another Galley server (pid ${holder}) is using ${dir}. Stop it first, or delete ${lockFile} if it is not running.`);
  }
  fs.writeFileSync(lockFile, String(process.pid));
  return () => fs.rmSync(lockFile, { force: true });
}

export async function initDb(options: { url?: string | null; dataDir?: string; inMemory?: boolean } = {}): Promise<void> {
  const url = options.url === undefined ? config.databaseUrl : options.url;
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    driver = {
      kind: 'postgres',
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      exec: async (sql) => {
        await pool.query(sql);
      },
      close: () => pool.end(),
    };
  } else {
    let dataDir: string | undefined;
    let unlock = () => {};
    if (!options.inMemory) {
      dataDir = path.join(options.dataDir ?? config.dataDir, 'pglite');
      fs.mkdirSync(dataDir, { recursive: true });
      unlock = lockDataDir(dataDir);
    }
    const lite = await PGlite.create(dataDir);
    driver = {
      kind: 'pglite',
      query: async (sql, params) => (await lite.query(sql, params)).rows,
      exec: async (sql) => {
        await lite.exec(sql);
      },
      close: async () => {
        await lite.close();
        unlock();
      },
    };
  }
  await driver.exec(SCHEMA);
}

export async function closeDb(): Promise<void> {
  await driver?.close();
  driver = null;
}

export const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === '23505';
