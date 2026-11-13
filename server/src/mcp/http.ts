import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { userFromApiToken } from '../auth.ts';
import { config } from '../config.ts';
import { createMcpServer } from './tools.ts';

/** Stateless Streamable HTTP endpoint: every POST is authenticated with a personal API token and served by a fresh server. */
export function mcpRouter(): express.Router {
  const router = express.Router();

  router.post('/', express.json({ limit: '8mb' }), async (req, res) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const auth = token ? await userFromApiToken(token) : null;
    if (!auth) {
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="galley"')
        .json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Missing or invalid Galley API token. Create one in Galley under Settings and send it as "Authorization: Bearer <token>".' },
        });
      return;
    }
    const server = createMcpServer({ auth, baseUrl: config.publicUrl ?? `${req.protocol}://${req.get('host')}` });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This MCP endpoint is stateless; use POST.' } });
  };
  router.get('/', notAllowed);
  router.delete('/', notAllowed);
  return router;
}
