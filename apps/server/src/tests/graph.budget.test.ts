import { describe, expect, it, beforeEach } from 'vitest';
import { cleanDb, makeApp, makeUser, makeWorkspace, makeSpace, sessionCookie, db } from './test-utils';
import { knowledgeEdges, pages } from '@zhipane/db';

describe('graph local budget, truncation and permissions', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
  });

  it('caps edges/nodes with a truncation marker and allows explicit expansion', async () => {
    const owner = await makeUser('graph-budget-owner@example.com');
    const ws = await makeWorkspace(owner, 'graph-budget-ws');
    const space = await makeSpace(ws, owner, 'graph-budget-space');
    const [a] = await db.insert(pages).values({
      workspaceId: ws.id, spaceId: space.id, title: 'center page',
      createdById: owner.id, updatedById: owner.id
    }).returning();
    const others = await db.insert(pages).values(Array.from({ length: 105 }, (_, i) => ({
      workspaceId: ws.id, spaceId: space.id, title: `linked page ${i}`,
      createdById: owner.id, updatedById: owner.id
    }))).returning();

    // 105 distinct edges from a — exceeds the default 100-edge / 60-node budget.
    await db.insert(knowledgeEdges).values(others.map((p, i) => ({
      workspaceId: ws.id, spaceId: space.id,
      sourceType: 'page', sourceId: a.id,
      targetType: 'page', targetId: p.id,
      relationType: 'related', confidence: 50 + (i % 10),
      evidence: { index: i }
    })));

    const cookie = await sessionCookie(owner);
    const res = await app.request(`/api/graph/space/${space.id}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.truncated).toBe(true);
    expect(body.edgeBudget).toBe(100);
    expect(body.edges.length).toBeLessThanOrEqual(100);
    expect(body.nodes.length).toBeLessThanOrEqual(60);

    const expanded = await app.request(`/api/graph/space/${space.id}?limit=300`, { headers: { cookie } });
    const expandedBody = await expanded.json();
    expect(expandedBody.edges.length).toBeGreaterThan(body.edges.length);
  });

  it('preserves the center node and marks one-hop truncation', async () => {
    const owner = await makeUser('graph-around-owner@example.com');
    const ws = await makeWorkspace(owner, 'graph-around-ws');
    const space = await makeSpace(ws, owner, 'graph-around-space');
    const [center] = await db.insert(pages).values({
      workspaceId: ws.id, spaceId: space.id, title: 'center',
      createdById: owner.id, updatedById: owner.id
    }).returning();
    const others = await db.insert(pages).values(Array.from({ length: 101 }, (_, i) => ({
      workspaceId: ws.id, spaceId: space.id, title: `neighbor ${i}`,
      createdById: owner.id, updatedById: owner.id
    }))).returning();
    await db.insert(knowledgeEdges).values(others.map((p) => ({
      workspaceId: ws.id, spaceId: space.id,
      sourceType: 'page', sourceId: center.id,
      targetType: 'page', targetId: p.id,
      relationType: 'related', confidence: 70, evidence: {}
    })));

    const cookie = await sessionCookie(owner);
    const res = await app.request(`/api/graph/around-page/${center.id}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.centerId).toBe(center.id);
    expect(body.nodes.some((n: { id: string; label: string }) => n.id === center.id && n.label === 'center')).toBe(true);
    expect(body.edges.length).toBeLessThanOrEqual(100);
    expect(body.truncated).toBe(true);
  });

  it('rejects outsiders on space and around-page endpoints', async () => {
    const owner = await makeUser('graph-perm-owner@example.com');
    const ws = await makeWorkspace(owner, 'graph-perm-ws');
    const space = await makeSpace(ws, owner, 'graph-perm-space');
    const [page] = await db.insert(pages).values({
      workspaceId: ws.id, spaceId: space.id, title: 'private',
      createdById: owner.id, updatedById: owner.id
    }).returning();
    const outsiderCookie = await sessionCookie(await makeUser('graph-perm-outsider@example.com'));

    expect((await app.request(`/api/graph/space/${space.id}`, { headers: { cookie: outsiderCookie } })).status).toBe(403);
    expect((await app.request(`/api/graph/around-page/${page.id}`, { headers: { cookie: outsiderCookie } })).status).toBe(403);
  });
});
