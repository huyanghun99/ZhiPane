import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { pages } from '@zhipane/db';
import type { AiTransformSource, TransformRequest } from '@zhipane/shared';
import { db } from '../db/client';
import { env } from '../env';
import { transformCache } from '../services/ai-transform/cache';
import { aiSnapshotRepository } from '../repositories/ai-snapshot.repository';
import { cleanDb, makeApp, makeSpace, makeUser, makeWorkspace, sessionCookie } from './test-utils';

async function seed() {
  const user = await makeUser('ai-route@example.com');
  const ws = await makeWorkspace(user, 'ai-ws');
  const sp = await makeSpace(ws, user);
  const [page] = await db.insert(pages).values({
    workspaceId: ws.id, spaceId: sp.id, title: 'Route page',
    createdById: user.id, updatedById: user.id, contentJson: { type: 'doc', content: [] },
    textContent: '路由测试正文', contentVersion: 1
  }).returning();
  return { user, ws, sp, page, cookie: await sessionCookie(user) };
}

function requestBody(wsId: string, spId: string, source: AiTransformSource): TransformRequest {
  return { workspaceId: wsId, spaceId: spId, action: 'summarize', source };
}

const selection: AiTransformSource = { type: 'selection', text: '这是一段用于路由级集成测试的短文。' };

async function postTransform(app: ReturnType<typeof makeApp>, body: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return app.request('/api/ai/transform/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: JSON.stringify(body)
  });
}

describe('AI transform route (real SSE)', () => {
  beforeEach(async () => {
    await cleanDb();
    transformCache.clear();
    aiSnapshotRepository.clear();
  });

  it('rejects anonymous calls before any provider work', async () => {
    const { ws, sp } = await seed();
    const res = await postTransform(makeApp(), requestBody(ws.id, sp.id, selection));
    expect(res.status).toBe(401);
  });

  it('returns 400 for a schema-invalid transform request', async () => {
    const { ws, sp, cookie } = await seed();
    const res = await postTransform(makeApp(), {
      workspaceId: ws.id, spaceId: sp.id, action: 'summarize',
      source: { type: 'snapshot', snapshotId: 'x'.repeat(40) },
      options: { unknownFlag: true }
    }, cookie);
    expect(res.status).toBe(400);
  });

  it('returns 403 for a space the caller cannot view', async () => {
    const { ws, sp } = await seed();
    const outsider = await makeUser('ai-route-outsider@example.com');
    const outsiderCookie = await sessionCookie(outsider);
    const res = await postTransform(makeApp(), requestBody(ws.id, sp.id, selection), outsiderCookie);
    expect(res.status).toBe(403);
  });

  it('returns 413 before auth/parsing for an oversized declared body', async () => {
    const res = await postTransform(makeApp(), { huge: true }, undefined, {
      'content-length': String(env.AI_TRANSFORM_MAX_REQUEST_BYTES + 1)
    });
    expect(res.status).toBe(413);
  });

  it('returns 429 when the request rate limit is exhausted', async () => {
    const { user, ws, sp, cookie } = await seed();
    for (let i = 0; i < env.RAG_RATE_LIMIT_PER_USER_PER_MINUTE; i++) {
      await db.execute(sql`INSERT INTO api_rate_limit_events(user_id, route_key) VALUES (${user.id}, 'ai.transform')`);
    }
    const res = await postTransform(makeApp(), requestBody(ws.id, sp.id, selection), cookie);
    expect(res.status).toBe(429);
  });

  it('streams real SSE meta/token/done frames', async () => {
    const { ws, sp, cookie } = await seed();
    const res = await postTransform(makeApp(), requestBody(ws.id, sp.id, selection), cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('data: {"type":"meta"');
    expect(text).toContain('data: {"type":"token"');
    expect(text).toContain('data: {"type":"done"');
  });

  it('stops streaming and closes the stream when the client cancels', async () => {
    const { ws, sp, cookie } = await seed();
    const res = await postTransform(makeApp(), requestBody(ws.id, sp.id, selection), cookie);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain('"type":"meta"');
    await reader.cancel();
  });

  it('reports an expired snapshot and succeeds after re-uploading it', async () => {
    const { ws, sp, page, cookie } = await seed();
    const app = makeApp();
    const expired = await postTransform(app, requestBody(ws.id, sp.id, {
      type: 'snapshot', snapshotId: 'missing-snapshot-id-12345'
    }), cookie);
    expect(await expired.text()).toContain('"code":"SNAPSHOT_EXPIRED"');

    const created = await app.request(`/api/ai/snapshots?workspaceId=${ws.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        workspaceId: ws.id, spaceId: sp.id, pageId: page.id, title: 'Route snapshot',
        contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '快照正文' }] }] }
      })
    });
    expect(created.status).toBe(200);
    const { snapshotId } = await created.json() as { snapshotId: string };

    const retried = await postTransform(app, {
      ...requestBody(ws.id, sp.id, { type: 'snapshot', snapshotId }), pageId: page.id
    }, cookie);
    const text = await retried.text();
    expect(text).toContain('"type":"done"');
    expect(text).not.toContain('SNAPSHOT_EXPIRED');
  });
});
