import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import {
  AGENT_SCOPES, createAgentToken, listAgentTokens, revokeAgentToken,
  audit, requireScope
} from '../middleware/agent-auth';
import { env } from '../env';
import { getAppPreferences, saveAppPreferences } from '../services/app-preferences';
import {
  ExternalJobError, type AgentActor,
  listExternalJobs, claimExternalJob, heartbeatExternalJob, getExternalJobPayload, getExternalJobResult,
  reindexExternalJobs, submitExternalResult, failExternalJob, getExternalMode
} from '../services/external-ai-jobs.service';

export const agentRoutes = new Hono<AppEnv>();
agentRoutes.use('*', authMiddleware);

/**
 * Credential management and instance-wide configuration are browser-session
 * operations. A scoped Agent Token must never reach them, even if a future
 * refactor accidentally widens the path allow-list again.
 */
async function browserSessionOnly(c: Context<AppEnv>, next: () => Promise<void>) {
  if (c.get('agentTokenId')) {
    return c.json({ error: 'Forbidden: browser session required' }, 403);
  }
  await next();
}
agentRoutes.use('/tokens', browserSessionOnly);
agentRoutes.use('/tokens/*', browserSessionOnly);
agentRoutes.use('/preferences', browserSessionOnly);
agentRoutes.use('/config', browserSessionOnly);

async function rows<T = Record<string, unknown>>(q: ReturnType<typeof sql>): Promise<T[]> {
  const r = await db.execute(q) as unknown as { rows: T[] };
  return r.rows ?? [];
}

// ------------------------------------------------------------ token management
const createTokenSchema = z.object({
  name: z.string().min(1).max(80),
  scopes: z.array(z.enum(AGENT_SCOPES)).min(1),
  workspaceId: z.string().uuid().nullable().optional(),
  ttlDays: z.number().int().min(1).max(365).optional()
});

agentRoutes.get('/tokens', async (c) => {
  return c.json({ tokens: await listAgentTokens(c.get('user').id) });
});

agentRoutes.post('/tokens', async (c) => {
  const body = createTokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid input', details: body.error.message }, 400);
  const v = body.data;
  // A token may only be bound to a workspace the caller belongs to.
  if (v.workspaceId) {
    const ok = await rows(sql`
      SELECT 1 FROM workspace_members WHERE workspace_id=${v.workspaceId}::uuid AND user_id=${c.get('user').id}::uuid LIMIT 1
    `);
    if (!ok.length) return c.json({ error: 'Forbidden: not a member of that workspace' }, 403);
  }
  const created = await createAgentToken({
    userId: c.get('user').id, name: v.name, scopes: v.scopes,
    workspaceId: v.workspaceId ?? null, ttlDays: v.ttlDays
  });
  await audit(c.get('user').id, undefined, 'agent.create_token', { name: v.name, scopes: v.scopes }, 'ok');
  // Plaintext is returned exactly once; only its hash is stored.
  return c.json({
    id: created.id, token: created.token, expiresAt: created.expiresAt,
    scopes: v.scopes, workspaceId: v.workspaceId ?? null,
    hint: '请立即保存此 Token，之后无法再次查看。'
  }, 201);
});

agentRoutes.delete('/tokens/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'Invalid id' }, 400);
  await revokeAgentToken(c.get('user').id, id);
  return c.json({ ok: true });
});

/** Ready-to-paste WorkBuddy mcp.json fragment for cloud deployment. */
agentRoutes.get('/config', (c) => {
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
  return c.json({
    workbuddy: {
      mcpServers: {
        zhipane: {
          type: 'http', url: `${base}/mcp`,
          headers: { Authorization: 'Bearer ${ZHIPANE_AGENT_TOKEN}' },
          description: 'ZhiPane 知识库 / 任务管理'
        }
      }
    },
    generic: {
      mcpServers: {
        zhipane: { url: `${base}/mcp`, headers: { Authorization: 'Bearer ${ZHIPANE_AGENT_TOKEN}' } }
      }
    }
  });
});

// ------------------------------------------------------------ instance preferences
agentRoutes.get('/preferences', async (c) => c.json(await getAppPreferences()));

agentRoutes.put('/preferences', async (c) => {
  // Instance-wide AI endpoints / credentials are owner-only, not just
  // browser-session-only.
  if (!c.get('user').isInstanceOwner) {
    return c.json({ error: 'Forbidden: instance owner required' }, 403);
  }
  const schema = z.object({
    aiExecutionMode: z.enum(['internal', 'external']).optional(),
    mcpEnabled: z.boolean().optional(),
    caldavEnabled: z.boolean().optional(),
    completion: z.object({
      baseUrl: z.string().max(500).optional(),
      model: z.string().max(200).optional(),
      apiKey: z.string().max(2000).optional()
    }).optional(),
    embedding: z.object({
      baseUrl: z.string().max(500).optional(),
      model: z.string().max(200).optional(),
      dimension: z.number().int().positive().max(4096).optional(),
      apiKey: z.string().max(2000).optional()
    }).optional()
  });
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', details: parsed.error.message }, 400);
  return c.json(await saveAppPreferences(parsed.data));
});

// ------------------------------------------------------------ external AI jobs
// Business logic lives in external-ai-jobs.service so REST and MCP share ONE
// implementation. These routes are thin HTTP adapters only.
function actorOf(c: Context<AppEnv>): AgentActor {
  return {
    userId: c.get('user').id,
    tokenId: c.get('agentTokenId') ?? null,
    workspaceId: c.get('agentWorkspaceId') ?? null
  };
}

function externalError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof ExternalJobError) return c.json({ error: err.message }, err.status as never);
  throw err;
}

agentRoutes.get('/jobs', async (c) => {
  if (!requireScope(c, 'ai:claim')) return c.json({ error: 'Forbidden: ai:claim required' }, 403);
  try { return c.json({ jobs: await listExternalJobs(actorOf(c)) }); }
  catch (err) { return externalError(c, err); }
});

agentRoutes.post('/jobs/claim', async (c) => {
  if (!requireScope(c, 'ai:claim')) return c.json({ error: 'Forbidden: ai:claim required' }, 403);
  try { return c.json({ job: await claimExternalJob(actorOf(c)) }); }
  catch (err) { return externalError(c, err); }
});

/** Renew the 10-minute lease of a claimed job (no-op after reclaim). */
agentRoutes.post('/jobs/:id/heartbeat', async (c) => {
  if (!requireScope(c, 'ai:claim')) return c.json({ error: 'Forbidden: ai:claim required' }, 403);
  const id = c.req.param('id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'Invalid id' }, 400);
  try { return c.json(await heartbeatExternalJob(actorOf(c), id)); }
  catch (err) { return externalError(c, err); }
});

agentRoutes.get('/jobs/:id/payload', async (c) => {
  if (!requireScope(c, 'ai:claim')) return c.json({ error: 'Forbidden: ai:claim required' }, 403);
  try { return c.json(await getExternalJobPayload(actorOf(c), c.req.param('id'))); }
  catch (err) { return externalError(c, err); }
});

agentRoutes.post('/jobs/:id/result', async (c) => {
  if (!requireScope(c, 'ai:submit')) return c.json({ error: 'Forbidden: ai:submit required' }, 403);
  try {
    const out = await submitExternalResult(actorOf(c), c.req.param('id'), await c.req.json().catch(() => null));
    void audit(c.get('user').id, c.get('agentTokenId'), 'ai.submit_result',
      { jobId: out.jobId, promptVersion: out.promptVersion }, 'ok');
    return c.json(out);
  } catch (err) { return externalError(c, err); }
});

agentRoutes.post('/jobs/:id/fail', async (c) => {
  if (!requireScope(c, 'ai:submit')) return c.json({ error: 'Forbidden: ai:submit required' }, 403);
  const body = z.object({ reason: z.string().max(500).default('agent failed') })
    .safeParse(await c.req.json().catch(() => ({})));
  try {
    return c.json(await failExternalJob(actorOf(c), c.req.param('id'),
      body.success ? body.data.reason : 'agent failed'));
  } catch (err) { return externalError(c, err); }
});

agentRoutes.get('/jobs/:id/result', async (c) => {
  try { return c.json({ result: await getExternalJobResult(actorOf(c), c.req.param('id')) }); }
  catch (err) { return externalError(c, err); }
});

/** Queue LLM-Wiki jobs for pages that have no successful external result yet. */
agentRoutes.post('/reindex', async (c) => {
  if (!requireScope(c, 'ai:claim')) return c.json({ error: 'Forbidden: ai:claim required' }, 403);
  const body = z.object({ workspaceId: z.string().uuid().optional(), limit: z.number().int().min(1).max(500).default(100), force: z.boolean().default(false) })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: 'Invalid input' }, 400);
  try { return c.json({ queued: await reindexExternalJobs(actorOf(c), body.data.workspaceId, body.data.limit, body.data.force) }); }
  catch (err) { return externalError(c, err); }
});

agentRoutes.get('/mode', async (c) => c.json(await getExternalMode()));

