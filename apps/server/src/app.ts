import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { cors } from 'hono/cors';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { env } from './env';
import { serveStatic } from '@hono/node-server/serve-static';
import { csrfGuard } from './middleware/csrf';
import { authRoutes } from './routes/auth';
import { workspaceRoutes } from './routes/workspaces';
import { spaceRoutes } from './routes/spaces';
import { pageRoutes } from './routes/pages';
import { searchRoutes } from './routes/search';
import { ragRoutes } from './routes/rag';
import { aiTransformRoutes } from './routes/ai-transform';
import { llmWikiRoutes } from './routes/llm-wiki';
import { captureRoutes } from './routes/capture';
import { attachmentRoutes } from './routes/attachments';
import { graphRoutes } from './routes/graph';
import { shareRoutes } from './routes/shares';
import { importExportRoutes } from './routes/import-export';
import { jobRoutes } from './routes/jobs';
import { settingsRoutes } from './routes/settings';
import { publicRoutes } from './routes/public';
import { backupRoutes } from './routes/backups';
import { taskRoutes } from './routes/tasks';
import { navRoutes } from './routes/nav';
import { agentRoutes } from './routes/agent';
import { trashRoutes } from './routes/trash';
import { mcpRoutes } from './routes/mcp';
import { caldavRoutes } from './routes/caldav';
import { healthHandler, diagnosticsHandler, metricsHandler } from './routes/health';
import { requestIdMiddleware } from './middleware/request-id';
import { logger } from './services/logger';

export function createApp() {
  const app = new Hono();
  // In development reflect the request Origin so the UI is reachable via the
  // Vite network URL or an IDE-forwarded port (credentials require a concrete
  // origin, not "*"). Production/test stay on the explicit allow-list.
  // Non-development origins mirror middleware/csrf.ts's allowedOrigins() rule.
  const productionOrigins = () => {
    const origins = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);
    if (env.PUBLIC_BASE_URL) {
      try {
        origins.add(new URL(env.PUBLIC_BASE_URL).origin);
      } catch {
        /* ignore malformed base url */
      }
    }
    if (env.WEB_ORIGINS) {
      for (const o of env.WEB_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)) {
        try {
          origins.add(new URL(o).origin);
        } catch {
          origins.add(o);
        }
      }
    }
    return [...origins];
  };
  const corsOrigin =
    env.NODE_ENV === 'development'
      ? (origin: string | undefined) => origin ?? ''
      : productionOrigins();
  app.use('*', cors({
    origin: corsOrigin, credentials: true,
    allowHeaders: ['Content-Type', 'Authorization', 'Depth', 'DAV', 'If-Match', 'If-None-Match', 'Prefer'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND', 'REPORT', 'MKCOL'],
    exposeHeaders: ['DAV', 'ETag', 'Schedule-Tag', 'Content-Type']
  }));
  app.use('*', csrfGuard);
  app.use('*', requestIdMiddleware());
  // X3 service discovery: a plain list so clients never have to guess paths.
  // No PII, no secrets — intentionally public (like /health).
  const ROUTE_MANIFEST = [
    { path: '/health', methods: ['GET'], description: 'DB + MCP write-tool self-test status' },
    { path: '/api/routes', methods: ['GET'], description: 'This manifest' },
    { path: '/mcp', methods: ['POST', 'GET'], description: 'MCP Streamable HTTP (JSON-RPC 2.0), Bearer Agent Token' },
    { path: '/api/auth', methods: ['*'], description: 'Login / signup / session' },
    { path: '/api/workspaces', methods: ['*'], description: 'Knowledge bases' },
    { path: '/api/spaces', methods: ['*'], description: 'Spaces inside a knowledge base' },
    { path: '/api/pages', methods: ['*'], description: 'Notes (create needs spaceId + title)' },
    { path: '/api/search', methods: ['*'], description: 'Full-text search' },
    { path: '/api/rag', methods: ['*'], description: 'RAG / knowledge Q&A' },
    { path: '/api/ai', methods: ['*'], description: 'Independent AI text transforms (snapshots + streaming)' },
    { path: '/api/llm-wiki', methods: ['*'], description: 'LLM Wiki jobs' },
    { path: '/api/capture', methods: ['*'], description: 'Quick capture' },
    { path: '/api/attachments', methods: ['*'], description: 'Upload/list/download assets (POST /upload is multipart)' },
    { path: '/api/io', methods: ['*'], description: 'Markdown import/export' },
    { path: '/api/backups', methods: ['*'], description: 'Backups' },
    { path: '/api/jobs', methods: ['*'], description: 'Background jobs' },
    { path: '/api/settings', methods: ['*'], description: 'Instance settings' },
    { path: '/api/public', methods: ['*'], description: 'Public share links' },
    { path: '/api/tasks', methods: ['*'], description: 'Tasks (events are tasks with dates; there is no /api/events)' },
    { path: '/api/nav', methods: ['*'], description: 'Navigation bookmarks' },
    { path: '/api/agent', methods: ['*'], description: 'Agent tokens, preferences, external AI jobs, config' },
    { path: '/api/trash', methods: ['GET', 'POST'], description: 'Soft-deleted entities and restore' },
    { path: '/caldav', methods: ['*'], description: 'CalDAV / .ics feed (no /api/calendar)' },
    { path: '/api/graph', methods: ['*'], description: 'Knowledge graph' },
    { path: '/api/shares', methods: ['*'], description: 'Page shares' }
  ];
  app.get('/api/routes', (c) => c.json({
    service: 'zhipane-server',
    version: '0.1.0',
    routes: ROUTE_MANIFEST,
    mcp: { endpoint: 'POST /mcp', protocolVersion: '2024-11-05', discovery: 'tools/list' },
    caldav: { base: '/caldav/<userId>/calendars/<workspaceId>/', hint: 'Use calendar_get_feed_url' }
  }));
  app.get('/health', healthHandler);
  app.get('/health/', healthHandler);
  app.get('/health/diagnostics', diagnosticsHandler);
  app.get('/health/metrics', metricsHandler);
  app.route('/api/auth', authRoutes);
  app.route('/api/workspaces', workspaceRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/pages', pageRoutes);
  app.route('/api/search', searchRoutes);
  app.route('/api/rag', ragRoutes);
  app.route('/api/ai', aiTransformRoutes);
  app.route('/api/llm-wiki', llmWikiRoutes);
  app.route('/api/capture', captureRoutes);
  app.route('/api/attachments', attachmentRoutes);
  app.route('/api/graph', graphRoutes);
  app.route('/api/shares', shareRoutes);
  app.route('/api/io', importExportRoutes);
  app.route('/api/backups', backupRoutes);
  app.route('/api/jobs', jobRoutes);
  app.route('/api/settings', settingsRoutes);
  app.route('/api/public', publicRoutes);
  app.route('/api/tasks', taskRoutes);
  app.route('/api/nav', navRoutes);
  app.route('/api/agent', agentRoutes);
  app.route('/api/trash', trashRoutes);
  app.route('/mcp', mcpRoutes);
  app.route('/caldav', caldavRoutes);
  // Serve the built web app only when the production bundle exists.
  // In dev the Vite server (5173) handles the UI; this avoids noisy
  // "root path not found" warnings during tests and dev.
  const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(webDistDir)) {
    const spaIndex = serveStatic({ root: webDistDir, path: 'index.html' });
    app.use('/assets/*', serveStatic({ root: webDistDir }));
    // Root-level static files (favicon.*, robots.txt, manifest, ...).
    app.use('/*', serveStatic({ root: webDistDir }));
    app.get('/', spaIndex);
    // SPA history fallback: /tasks, /p/:id, /share/:token are client routes.
    // Server-owned paths keep their normal JSON 404 from notFound().
    app.get('/*', (c, next) => {
      const path = c.req.path;
      if (
        path === '/api' || path.startsWith('/api/') ||
        path.startsWith('/mcp') || path.startsWith('/caldav') || path.startsWith('/health')
      ) return next();
      return spaIndex(c, next);
    });
  }
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    logger.error('unhandled error', { err: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    if (env.NODE_ENV === 'production') return c.json({ error: 'Internal server error' }, 500);
    return c.json({ error: 'Internal server error', message: err.message }, 500);
  });
  return app;
}
