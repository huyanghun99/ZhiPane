import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { createSnapshotSchema, transformRequestSchema, type AiTransformEvent } from '@zhipane/shared';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { rateLimitMiddleware } from '../middleware/rate-limit';
import { env } from '../env';
import { createAiProviderForContext, isAiDisabledError } from '../services/ai.service';
import { createSnapshotForContext, runTransform, TransformServiceError } from '../services/ai-transform.service';
import { buildTextPlan } from '../utils/ai-text-plan';

export const aiTransformRoutes = new Hono<AppEnv>();
aiTransformRoutes.use('*', authMiddleware);

function tooLarge(c: { req: { header: (name: string) => string | undefined } }): boolean {
  const length = Number(c.req.header('content-length') ?? '0');
  return Number.isFinite(length) && length > env.AI_TRANSFORM_MAX_REQUEST_BYTES;
}

aiTransformRoutes.post('/snapshots', rateLimitMiddleware('ai.snapshot'), zValidator('json', createSnapshotSchema), async (c) => {
  if (tooLarge(c)) return c.json({ error: '请求体过大' }, 413);
  const user = c.get('user');
  const input = c.req.valid('json');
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
      }).normalizedText
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof TransformServiceError && err.code === 'FORBIDDEN') return c.json({ error: err.message }, 403);
    return c.json({ error: err instanceof Error ? err.message : '快照创建失败' }, 400);
  }
});

aiTransformRoutes.post('/transform/stream', rateLimitMiddleware('ai.transform'), zValidator('json', transformRequestSchema), async (c) => {
  if (tooLarge(c)) return c.json({ error: '请求体过大' }, 413);
  const user = c.get('user');
  const input = c.req.valid('json');

  // Refuse disabled spaces before opening the stream.
  try {
    await createAiProviderForContext({ workspaceId: input.workspaceId, spaceId: input.spaceId, userId: user.id });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: 'AI is disabled for this space' }, 403);
    throw err;
  }

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event: AiTransformEvent | { type: 'ping' }) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      const heartbeat = setInterval(() => {
        try { controller.enqueue(encoder.encode(': keep-alive\n\n')); } catch { /* closed */ }
      }, 15_000);
      try {
        for await (const event of runTransform({
          userId: user.id,
          request: input,
          signal: c.req.raw.signal
        })) {
          send(event);
        }
      } catch (err) {
        send({ type: 'error', code: 'INTERNAL', message: err instanceof Error ? err.message : String(err), retryable: true });
      } finally {
        clearInterval(heartbeat);
        try { controller.close(); } catch { /* already closed */ }
      }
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
