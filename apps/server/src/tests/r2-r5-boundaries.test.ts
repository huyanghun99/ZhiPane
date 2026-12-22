import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { documentChunks, navLinks, pages } from '@zhipane/db';

import { createApp } from '../app';
import { createAgentToken } from '../middleware/agent-auth';
import { enqueueJob } from '../services/job-runner';
import { cleanDb, db, makeSpace, makeUser, makeWorkspace, runPendingJob, sessionCookie, sql } from './test-utils';

async function makePage(user: { id: string }, ws: { id: string }, sp: { id: string }, title: string, text: string) {
  const [page] = await db.insert(pages).values({
    workspaceId: ws.id, spaceId: sp.id, title, textContent: text, ftsTokens: text,
    contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    contentVersion: 1, status: 'normal', llmProcessStatus: 'pending',
    createdById: user.id, updatedById: user.id
  }).returning();
  return page;
}

describe('R2-R5 boundary acceptance', () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    await cleanDb();
    app = createApp();
  });

  it('R2.1 rejects foreign nav link writes and a mixed reorder without changing the database', async () => {
    const owner = await makeUser();
    const outsider = await makeUser();
    const wsA = await makeWorkspace(owner, 'nav-a');
    const wsB = await makeWorkspace(outsider, 'nav-b');
    const cookieA = await sessionCookie(owner);
    const cookieB = await sessionCookie(outsider);
    const groupA = await (await app.request('/api/nav/groups?workspaceId=' + wsA.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ title: 'A', position: 0 })
    })).json() as { group: { id: string } };
    const groupB = await (await app.request('/api/nav/groups?workspaceId=' + wsB.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ title: 'B', position: 0 })
    })).json() as { group: { id: string } };
    const linkB = await (await app.request(`/api/nav/groups/${groupB.group.id}/links?workspaceId=${wsB.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ name: 'secret', url: 'https://example.com', position: 0 })
    })).json() as { link: { id: string; name: string } };

    const patch = await app.request(`/api/nav/links/${linkB.link.id}?workspaceId=${wsA.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ name: 'stolen' })
    });
    expect(patch.status).toBe(404);
    expect(await patch.text()).not.toContain('secret');

    const before = await db.select().from(navLinks).where(eq(navLinks.id, linkB.link.id));
    const reorder = await app.request('/api/nav/reorder?workspaceId=' + wsA.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ links: [{ id: linkB.link.id, groupId: groupA.group.id, position: 0 }] })
    });
    expect(reorder.status).toBe(403);
    const after = await db.select().from(navLinks).where(eq(navLinks.id, linkB.link.id));
    expect(after).toEqual(before);
  });

  it('R2.1 invalidates an agent token when the owner loses workspace membership', async () => {
    const owner = await makeUser();
    const ws = await makeWorkspace(owner, 'token-ws');
    const generated = await createAgentToken({
      userId: owner.id, name: 'test', scopes: ['kb:read'], workspaceId: ws.id
    });
    const allowed = await app.request('/api/agent/mode', {
      headers: { Authorization: `Bearer ${generated.token}` }
    });
    expect(allowed.status).toBe(200);
    await db.execute(sql`DELETE FROM workspace_members WHERE workspace_id=${ws.id}::uuid AND user_id=${owner.id}::uuid`);
    const denied = await app.request('/api/agent/mode', {
      headers: { Authorization: `Bearer ${generated.token}` }
    });
    expect(denied.status).toBe(401);
  });

  it('R3.1 requires an explicit single space scope for RAG', async () => {
    const owner = await makeUser();
    const ws = await makeWorkspace(owner, 'rag-ws');
    const sp = await makeSpace(ws, owner, 'rag-space');
    const cookie = await sessionCookie(owner);
    const missing = await app.request('/api/rag/ask', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ workspaceId: ws.id, query: 'anything' })
    });
    expect(missing.status).toBe(400);
    const other = await makeSpace(ws, owner, 'other-space');
    const page = await makePage(owner, ws, sp, 'private note', 'secret body');
    const mismatched = await app.request('/api/rag/ask', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ workspaceId: ws.id, spaceId: other.id, pageId: page.id, query: 'secret' })
    });
    expect(mismatched.status).toBe(403);
  });

  it('R4.1 keeps historical chunks as evidence but searches only the published generation', async () => {
    const owner = await makeUser();
    const ws = await makeWorkspace(owner, 'index-ws');
    const sp = await makeSpace(ws, owner, 'index-space');
    const cookie = await sessionCookie(owner);
    const page = await makePage(owner, ws, sp, 'rebuild note', 'OLD-UNIQUE-TOKEN');
    await enqueueJob({
      workspaceId: ws.id, spaceId: sp.id, entityType: 'page', entityId: page.id,
      type: 'page.process_llm', sourceVersion: 1, dedupeKey: `test:page:${page.id}:1`
    });
    await db.execute(sql`UPDATE jobs SET run_after=now() WHERE entity_id=${page.id}::uuid AND status='pending'`);
    expect(await runPendingJob()).toBe(true);
    const first = await db.select().from(documentChunks).where(eq(documentChunks.pageId, page.id));
    expect(first.length).toBeGreaterThan(0);

    await db.execute(sql`
      UPDATE pages SET content_version=2, text_content='NEW-UNIQUE-TOKEN', fts_tokens='new unique token',
        content_json='{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"NEW-UNIQUE-TOKEN"}]}]}'::jsonb,
        llm_process_status='pending', updated_at=now() WHERE id=${page.id}::uuid
    `);
    await enqueueJob({
      workspaceId: ws.id, spaceId: sp.id, entityType: 'page', entityId: page.id,
      type: 'page.process_llm', sourceVersion: 2, dedupeKey: `test:page:${page.id}:2`
    });
    await db.execute(sql`UPDATE jobs SET run_after=now() WHERE entity_id=${page.id}::uuid AND status='pending'`);
    expect(await runPendingJob()).toBe(true);
    const all = await db.select().from(documentChunks).where(eq(documentChunks.pageId, page.id));
    expect(all.length).toBeGreaterThan(first.length);
    const [pointer] = await db.select({ generation: pages.currentChunkGeneration }).from(pages).where(eq(pages.id, page.id));
    const current = all.filter((c) => (c.metadata as { generation?: string }).generation === pointer.generation);
    expect(current.length).toBeGreaterThan(0);
    expect(current.some((c) => c.content.includes('NEW-UNIQUE-TOKEN'))).toBe(true);

    const search = await (await app.request('/api/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ workspaceId: ws.id, spaceId: sp.id, query: 'OLD-UNIQUE-TOKEN', mode: 'keyword', limit: 10 })
    })).json() as { results: unknown[] };
    expect(search.results).toHaveLength(0);
  });

  it('R5 server aggregates review stats and calendar independently of the paged list', async () => {
    const owner = await makeUser();
    const ws = await makeWorkspace(owner, 'task-ws');
    const sp = await makeSpace(ws, owner, 'task-space');
    const cookie = await sessionCookie(owner);
    const created = await app.request('/api/tasks?workspaceId=' + ws.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        title: '今后 501 条之外的任务', spaceId: sp.id, status: 'scheduled',
        startDate: '2030-01-02T10:00:00.000Z', endDate: '2030-01-02T11:00:00.000Z'
      })
    });
    expect(created.status).toBe(201);
    const review = await (await app.request(`/api/tasks/review-stats?workspaceId=${ws.id}`, { headers: { cookie } })).json();
    expect(review.total).toBe(1);
    const calendar = await (await app.request(
      `/api/tasks/calendar?workspaceId=${ws.id}&from=2030-01-01T00:00:00Z&to=2030-01-03T00:00:00Z`,
      { headers: { cookie } }
    )).json() as { tasks: unknown[]; total: number };
    expect(calendar.total).toBe(1);
    expect(calendar.tasks).toHaveLength(1);
  });
});
