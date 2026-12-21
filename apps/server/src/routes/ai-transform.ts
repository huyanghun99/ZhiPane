import { Hono, type Context, type Next } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { createSnapshotSchema, transformRequestSchema, type AiTransformEvent } from '@zhipane/shared';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { rateLimitMiddleware } from '../middleware/rate-limit';
import { env } from '../env';
import { createAiProviderForContext, isAiDisabledError } from '../services/ai.service';
import {
  assertSpaceAccess, assertSpaceInWorkspace, createSnapshotForContext,
  runTransform, TransformServiceError
} from '../services/ai-transform.service';
import { buildTextPlan } from '../utils/ai-text-plan';

export const aiTransformRoutes = new Hono<AppEnv>();

/** Reject oversized payloads before auth, body parsing or schema validation. */
function bodyLimitMiddleware(limit: number) {
  return async (c: Context, next: Next) => {
    const declared = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > limit) {
      return c.json({ error: '请求体过大' }, 413);
    }
    const body = c.req.raw.clone().body;
    if (body) {
      const reader = body.getReader();
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) {
            void reader.cancel().catch(() => { /* already closed */ });
            return c.json({ error: '请求体过大' }, 413);
          }
        }
      } catch {
        // Malformed body is reported by the schema validator on the original.
      }
    }
    await next();
  };
}

aiTransformRoutes.use('*', bodyLimitMiddleware(env.AI_TRANSFORM_MAX_REQUEST_BYTES));
aiTransformRoutes.use('*', authMiddleware);

/**
 * Authorisation precedes provider resolution: an unauthorised caller must get
 * 403, never an AI_DISABLED oracle from a space they cannot access.
 */
async function guardSpace(
  c: Context<AppEnv>,
  workspaceId: string,
  spaceId: string,
  action: string
): Promise<Response | null> {
  try {
    await assertSpaceAccess(c.get('user').id, spaceId, action);
    await assertSpaceInWorkspace(spaceId, workspaceId);
  } catch (err) {
    if (err instanceof TransformServiceError && err.code === 'FORBIDDEN') {
      return c.json({ error: 'Forbidden' }, 403);
    }
    throw err;
  }
  return null;
}

aiTransformRoutes.post('/snapshots', rateLimitMiddleware('ai.snapshot'), zValidator('json', createSnapshotSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  const denied = await guardSpace(c, input.workspaceId, input.spaceId, 'summarize');
  if (denied) return denied;
  try {
    const result = await createSnapshotForContext({
      userId: user.id,
      workspaceId: input.workspaceId,
      spaceId: input.spaceId,
      pageId: input.pageId,
      draftId: input.draftId,
      title: input.title ?? '',
      contentJson: input.contentJson,
      textContent: buildTextPlan({
        title: input.title,
        contentJson: input.contentJson,
        maxPieceTokens: Number.MAX_SAFE_INTEGER
      }).normalizedText,
      action: 'summarize'
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof TransformServiceError && err.code === 'FORBIDDEN') return c.json({ error: err.message }, 403);
    return c.json({ error: err instanceof Error ? err.message : '快照创建失败' }, 400);
  }
});

aiTransformRoutes.post('/transform/stream', rateLimitMiddleware('ai.transform'), zValidator('json', transformRequestSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  const denied = await guardSpace(c, input.workspaceId, input.spaceId, input.action);
  if (denied) return denied;

  // Refuse disabled spaces before opening the stream.
  try {
    await createAiProviderForContext({ workspaceId: input.workspaceId, spaceId: input.spaceId, userId: user.id });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: 'AI is disabled for this space' }, 403);
    throw err;
  }

  const abort = new AbortController();
  if (c.req.raw.signal.aborted) abort.abort();
  else c.req.raw.signal.addEventListener('abort', () => abort.abort(), { once: true });

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event: AiTransformEvent | { type: 'ping' }) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          return true;
        } catch {
          // Client disconnected; never rethrow from inside catch().
          abort.abort();
          return false;
        }
      };
      const heartbeat = setInterval(() => {
        try { controller.enqueue(encoder.encode(': keep-alive\n\n')); } catch { abort.abort(); }
      }, 15_000);
      try {
        for await (const event of runTransform({
          userId: user.id,
          request: input,
          signal: abort.signal
        })) {
          if (!send(event)) break;
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          send({ type: 'error', code: 'INTERNAL', message: err instanceof Error ? err.message : String(err), retryable: true });
        }
      } finally {
        clearInterval(heartbeat);
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      abort.abort();
    }
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    }
  });
});
