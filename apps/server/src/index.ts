import './env-load';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { env } from './env';
import { startJobRunner, stopJobRunner } from './services/job-runner';
import { runToolsSelfTest } from './services/tools-selftest';
import { logger } from './services/logger';

const app = createApp();
startJobRunner();

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  logger.info('ZhiPane API listening', { port: info.port, host: `http://127.0.0.1:${info.port}` });
});

// Exercise the MCP write paths at boot. Failures are surfaced through
// /health (503 + toolsSelfTest.failures) and logged, so CI/monitoring sees a
// broken tool instead of a misleading all-green health check.
void runToolsSelfTest().then((r) => {
  if (r.fail > 0) logger.error('MCP write tools self-test FAILED', { failures: r.failures });
  else logger.info('MCP write tools self-test ok', { pass: r.pass, skipped: r.skipped });
}).catch((err) => {
  logger.error('MCP write tools self-test could not run', { err: String(err) });
});

// Graceful shutdown: stop the poll loop, let an in-flight job finish, then close
// the HTTP server (Gate: SIGTERM/SIGINT 不再留下僵尸 job).
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown requested', { signal });
  await stopJobRunner();
  server.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
  // Force-exit if connections keep the server from closing.
  setTimeout(() => process.exit(0), 15000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
