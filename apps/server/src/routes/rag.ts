import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { and, eq, desc } from 'drizzle-orm';
import { ragAskSchema } from '@zhipane/shared';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { rateLimitMiddleware } from '../middleware/rate-limit';
import { askRag, RagScopeError, resolveRagScope, streamRag } from '../services/rag.service';
import { isAiDisabledError, createAiProviderForContext } from '../services/ai.service';
import { db } from '../db/client';
import { ragSessions } from '@zhipane/db';
import { recordActivity } from '../services/activity.service';
import { canViewSpace, canViewWorkspace } from '../services/permission.service';

export const ragRoutes = new Hono<AppEnv>();
ragRoutes.use('*', authMiddleware);
ragRoutes.post('/ask', rateLimitMiddleware('rag.ask'), zValidator('json', ragAskSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  let scope;
  try {
    scope = await resolveRagScope({ userId: user.id, ...input });
  } catch (err) {
    if (err instanceof RagScopeError) return c.json({ error: err.message }, err.status);
    throw err;
  }
  let answer;
  try {
    answer = await askRag({ userId: user.id, ...input, ...scope });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: 'AI is disabled for this space' }, 403);
    throw err;
  }
  const [session] = await db.insert(ragSessions).values({
    workspaceId: input.workspaceId, spaceId: input.spaceId ?? null, userId: user.id,
    query: input.query, answer: answer.answer, citations: answer.citations
  }).returning();
  // Phase 5 (F3): a RAG answer that finally cites a Topic is genuine activity.
  if (input.spaceId) {
    for (const cit of answer.citations) {
      if (cit.topicId) {
        await recordActivity({ workspaceId: input.workspaceId, spaceId: input.spaceId, entityType: 'topic', entityId: cit.topicId, eventType: 'rag_citation', userId: user.id }).catch(() => {});
      }
    }
  }
  return c.json({ ...answer, sessionId: session.id });
});

// Real Server-Sent-Events stream. Events arrive in this order:
//   sources -> token* -> citation* -> done (with sessionId) | error
// so the client can show provenance *before* the answer text.
ragRoutes.post('/ask/stream', rateLimitMiddleware('rag.ask.stream'), zValidator('json', ragAskSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  let scope;
  try {
    scope = await resolveRagScope({ userId: user.id, ...input });
  } catch (err) {
    if (err instanceof RagScopeError) return c.json({ error: err.message }, err.status);
    throw err;
  }

  // Pre-check the space policy. A disabled space must not even open the stream.
  try {
    await createAiProviderForContext({ workspaceId: input.workspaceId, spaceId: scope.spaceId, userId: user.id });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: 'AI is disabled for this space' }, 403);
    throw err;
  }
  const requestSignal = c.req.raw.signal;

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));

      let citations: unknown[] = [];
      let answer = '';
      let sessionId: string | undefined;
      try {
        for await (const ev of streamRag({ userId: user.id, ...input, ...scope, signal: requestSignal })) {
          if (ev.type === 'sources') citations = ev.citations;
          if (ev.type === 'done') {
            answer = ev.answer;
            // Persist the session so it shows up in history.
            const [session] = await db.insert(ragSessions).values({
              workspaceId: input.workspaceId, spaceId: input.spaceId ?? null, userId: user.id,
              query: input.query, answer, citations
            }).returning();
            sessionId = session?.id;
            if (input.spaceId) {
              for (const cit of citations as Array<{ topicId?: string }>) {
                if (cit.topicId) {
                  await recordActivity({ workspaceId: input.workspaceId, spaceId: input.spaceId, entityType: 'topic', entityId: cit.topicId, eventType: 'rag_citation', userId: user.id }).catch(() => {});
                }
              }
            }
            send({ type: 'done', answer, sessionId });
            continue;
          }
          send(ev);
        }
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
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

ragRoutes.get('/sessions', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.query('spaceId');
  const workspaceId = c.req.query('workspaceId');
  if (spaceId && !(await canViewSpace(user.id, spaceId))) return c.json({ error: 'Forbidden' }, 403);
  if (workspaceId && !(await canViewWorkspace(user.id, workspaceId))) return c.json({ error: 'Forbidden' }, 403);
  const conditions = [eq(ragSessions.userId, user.id)];
  if (spaceId) conditions.push(eq(ragSessions.spaceId, spaceId));
  if (workspaceId) conditions.push(eq(ragSessions.workspaceId, workspaceId));
  const rows = await db.select().from(ragSessions).where(and(...conditions)).orderBy(desc(ragSessions.createdAt)).limit(50);
  return c.json({ sessions: rows });
});

ragRoutes.get('/sessions/:id', async (c) => {
  const user = c.get('user');
  const [session] = await db.select().from(ragSessions).where(eq(ragSessions.id, c.req.param('id'))).limit(1);
  if (!session) return c.json({ error: 'Not found' }, 404);
  if (session.userId !== user.id) return c.json({ error: 'Forbidden' }, 403);
  return c.json({ session });
});
