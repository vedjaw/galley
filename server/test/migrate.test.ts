import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';
import { closeDb, db, initDb } from '../src/db.ts';

it('moves the single owner of projects made before co-owners into the members', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'galley-migrate-'));
  // The tables as they were, with one project owned through projects.owner_id and shared with an editor.
  const legacy = await PGlite.create(path.join(dir, 'pglite'));
  await legacy.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      main_file TEXT NOT NULL DEFAULT 'main.tex', compiler TEXT NOT NULL DEFAULT 'pdflatex', ai_edit_mode TEXT NOT NULL DEFAULT 'review',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE project_members (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (project_id, user_id));
    INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'a@example.com', 'A', 'x'), ('u2', 'b@example.com', 'B', 'x');
    INSERT INTO projects (id, name, owner_id, created_at) VALUES ('p1', 'Paper', 'u1', '2026-01-01T00:00:00Z');
    INSERT INTO project_members (project_id, user_id, role) VALUES ('p1', 'u2', 'editor');
  `);
  await legacy.close();
  try {
    for (let start = 0; start < 2; start++) {
      // A second start finds nothing left to move.
      await initDb({ url: null, dataDir: dir });
      expect(await db.query('SELECT project_id, user_id, role, created_at FROM project_members ORDER BY created_at')).toEqual([
        { project_id: 'p1', user_id: 'u1', role: 'owner', created_at: new Date('2026-01-01T00:00:00Z') },
        { project_id: 'p1', user_id: 'u2', role: 'editor', created_at: expect.any(Date) },
      ]);
      expect(await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'projects' AND column_name = 'owner_id'`)).toEqual([]);
      await closeDb();
    }
  } finally {
    await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
