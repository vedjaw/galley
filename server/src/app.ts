import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { csrfGuard, sessionMiddleware } from './auth.ts';
import { attachCollab, hocuspocus } from './collab.ts';
import { config } from './config.ts';
import { closeDb, initDb } from './db.ts';
import { mcpRouter } from './mcp/http.ts';
import { adminRouter } from './routes/admin.ts';
import { authRouter } from './routes/auth.ts';
import { commentsRouter } from './routes/comments.ts';
import { compileRouter } from './routes/compile.ts';
import { filesRouter } from './routes/files.ts';
import { membersRouter } from './routes/members.ts';
import { projectsRouter } from './routes/projects.ts';
import { proposalsRouter } from './routes/proposals.ts';
import { tokensRouter } from './routes/tokens.ts';
import { HttpError } from './util.ts';

export interface StartOptions {
  port?: number;
  host?: string;
  /** 'vite' serves the web app with hot reload, 'static' serves web/dist, 'none' serves only the API. */
  web?: 'vite' | 'static' | 'none';
  db?: Parameters<typeof initDb>[0];
}

function trustProxySetting(value: string): boolean | number | string {
  if (value === 'true' || value === 'false') return value === 'true';
  return /^\d+$/.test(value) ? Number(value) : value;
}

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message });
  } else if (error?.type === 'entity.too.large') {
    res.status(413).json({ error: 'That upload is too large' });
  } else if (error?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'The request body is not valid JSON' });
  } else {
    console.error(error);
    res.status(500).json({ error: 'Something went wrong on the server' });
  }
};

function apiRouter(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '12mb' }));
  router.use(sessionMiddleware);
  router.use(csrfGuard);
  router.use(authRouter, projectsRouter, filesRouter, membersRouter, compileRouter, proposalsRouter, commentsRouter, tokensRouter, adminRouter);
  router.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  return router;
}

export async function startServer(options: StartOptions = {}) {
  await initDb(options.db);
  const web = options.web ?? 'none';
  const app = express();
  app.set('trust proxy', trustProxySetting(config.trustProxy));
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' });
    next();
  });
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  app.use('/mcp', mcpRouter());
  app.use('/api', apiRouter());
  // MCP clients probe for OAuth metadata; answer plainly instead of with the web app.
  app.use('/.well-known', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const server = http.createServer(app);
  const stopCollab = attachCollab(server, { rejectOtherUpgrades: web !== 'vite' });
  // Upgraded sockets (editors, Vite HMR) keep server.close() waiting, so track every socket to end them on shutdown.
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  let stopVite: (() => Promise<void>) | null = null;

  if (web === 'vite') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      root: config.webDir,
      configFile: path.join(config.webDir, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: { server } },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    stopVite = () => vite.close();
  } else if (web === 'static') {
    const dist = path.join(config.webDir, 'dist');
    if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error(`Web build not found in ${dist}. Run "npm run build" first.`);
    app.use((_req, res, next) => {
      res.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
          "worker-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
      );
      next();
    });
    app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }));
    app.use(express.static(dist, { index: false }));
    app.get('/{*path}', (_req, res) => {
      res.set('Cache-Control', 'no-cache').sendFile(path.join(dist, 'index.html'));
    });
  }
  app.use(errorHandler);

  await new Promise<void>((resolve) => server.listen(options.port ?? config.port, options.host ?? config.host, resolve));

  async function close(): Promise<void> {
    stopCollab();
    hocuspocus.flushPendingStores();
    for (let waited = 0; hocuspocus.getDocumentsCount() > 0 && waited < 5000; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await stopVite?.();
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
    await closeDb();
  }

  return { app, server, port: (server.address() as AddressInfo).port, close };
}
