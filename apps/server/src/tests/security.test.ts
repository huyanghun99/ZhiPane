import { describe, expect, it, beforeEach } from 'vitest';
import { cleanDb, makeApp, makeUser, makeWorkspace, makeSpace, sessionCookie, cookieFromResponse, db, sql } from './test-utils';
import { knowledgeEdges, pages } from '@zhipane/db';
import { deterministicVector, vectorToSqlLiteral } from '../services/ai.service';
import { tokenizeChineseFriendly } from '../utils/text';
import { sha256 } from '../utils/crypto';

describe('phase1 page creation security', () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
  });

  it('derives workspaceId from spaceId (no cross-workspace pollution)', async () => {
    const a = await makeUser('a@example.com');
    const wsA = await makeWorkspace(a, 'wsA');
    const spaceA = await makeSpace(wsA, a, 'spaceA');

    const b = await makeUser('b@example.com');
    const wsB = await makeWorkspace(b, 'wsB');
    const spaceB = await makeSpace(wsB, b, 'spaceB');

    // userB creates a page inside spaceB; we will try to use it as a
    // cross-workspace parent from spaceA.
    const cookieB = await sessionCookie(b);
    const resB = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ spaceId: spaceB.id, title: 'page in B' })
    });
    expect(resB.status).toBe(201);
    const pageB = (await resB.json()).page;

    const cookieA = await sessionCookie(a);
    // Attempt to attach a foreign-space page as parent -> rejected.
    const bad = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ spaceId: spaceA.id, parentPageId: pageB.id, title: 'evil' })
    });
    expect(bad.status).toBe(400);

    // A normal create in spaceA must resolve to wsA's workspaceId, never wsB.
    const good = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ spaceId: spaceA.id, title: 'legit' })
    });
    expect(good.status).toBe(201);
    const created = (await good.json()).page;
    expect(created.workspaceId).toBe(wsA.id);
    expect(created.workspaceId).not.toBe(wsB.id);
  });
});

describe('phase1 attachment upload security', () => {
  let app: ReturnType<typeof makeApp>;
  let cookie: string;
  let pageId: string;
  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
    const u = await makeUser('up@example.com');
    const ws = await makeWorkspace(u, 'ws');
    const sp = await makeSpace(ws, u, 'sp');
    cookie = await sessionCookie(u);
    const res = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ spaceId: sp.id, title: 'p' })
    });
    pageId = (await res.json()).page.id;
  });

  it('only trusts pageId and derives space/workspace from it', async () => {
    const other = await makeUser('other@example.com');
    const ws2 = await makeWorkspace(other, 'ws2');
    const sp2 = await makeSpace(ws2, other, 'sp2');
    const form = new FormData();
    form.append('file', new File(['hello'], 'note.txt', { type: 'text/plain' }));
    form.append('pageId', pageId);
    // Attacker tries to force a different workspace/space.
    form.append('workspaceId', ws2.id);
    form.append('spaceId', sp2.id);
    const res = await app.request('/api/attachments/upload', { method: 'POST', headers: { cookie }, body: form });
    expect(res.status).toBe(201);
    const att = (await res.json()).attachment;
    // The stored scope must come from the page, not the submitted values.
    expect(att.workspaceId).not.toBe(ws2.id);
    expect(att.spaceId).not.toBe(sp2.id);
  });

  it('rejects disallowed MIME types', async () => {
    const form = new FormData();
    form.append('file', new File(['<html>'], 'x.html', { type: 'text/html' }));
    form.append('pageId', pageId);
    const res = await app.request('/api/attachments/upload', { method: 'POST', headers: { cookie }, body: form });
    expect(res.status).toBe(415);
  });

  it('sanitizes filename and prevents path traversal', async () => {
    const form = new FormData();
    form.append('file', new File(['data'], '../../../evil.txt', { type: 'text/plain' }));
    form.append('pageId', pageId);
    const res = await app.request('/api/attachments/upload', { method: 'POST', headers: { cookie }, body: form });
    expect(res.status).toBe(201);
    const att = (await res.json()).attachment;
    // Display name keeps no path separators (so it can't escape a directory).
    expect(att.fileName).not.toContain('/');
    expect(att.fileName).not.toContain('\\');
    // On-disk key is UUID-based, never contains user input / '..'.
    expect(att.storageKey).not.toContain('..');
    expect(att.storageKey).not.toContain('/../');
  });
});

describe('phase1 session management', () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
  });

  async function login(email: string) {
    await makeUser(email);
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123' })
    });
    expect(res.status).toBe(200);
    return cookieFromResponse(res);
  }

  it('revoking the current session invalidates it (logout)', async () => {
    const cookie = await login('s1@example.com');
    const me1 = await app.request('/api/auth/me', { headers: { cookie } });
    expect(me1.status).toBe(200);

    const out = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);

    const me2 = await app.request('/api/auth/me', { headers: { cookie } });
    expect(me2.status).toBe(401);
  });

  it('revoke-all invalidates every session', async () => {
    const cookie = await login('s2@example.com');
    const me1 = await app.request('/api/auth/me', { headers: { cookie } });
    expect(me1.status).toBe(200);

    const revoke = await app.request('/api/auth/sessions/revoke-all', { method: 'POST', headers: { cookie } });
    expect(revoke.status).toBe(200);

    const me2 = await app.request('/api/auth/me', { headers: { cookie } });
    expect(me2.status).toBe(401);
  });

  it('CSRF: foreign Origin on a mutating request is rejected', async () => {
    const u = await makeUser('s3@example.com');
    const body = JSON.stringify({ email: u.email, password: 'password123' });
    // No Origin -> same-origin / test harness -> allowed (and succeeds).
    const noOrigin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    expect(noOrigin.status).toBe(200);

    // Foreign Origin -> rejected with 403.
    const evil = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://evil.example.com' },
      body
    });
    expect(evil.status).toBe(403);
  });
});

describe('T1-1 Agent Token scope / workspace boundary', () => {
  let app: ReturnType<typeof makeApp>;
  let user: Awaited<ReturnType<typeof makeUser>>;
  let wsA: Awaited<ReturnType<typeof makeWorkspace>>;
  let wsB: Awaited<ReturnType<typeof makeWorkspace>>;
  let token: string;

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
    user = await makeUser('agent-boundary@example.com');
    wsA = await makeWorkspace(user, 'wsA');
    wsB = await makeWorkspace(user, 'wsB');
    const cookie = await sessionCookie(user);
    const res = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name: 'low-privilege', scopes: ['kb:read'], workspaceId: wsA.id })
    });
    expect(res.status).toBe(201);
    token = (await res.json() as { token: string }).token;
  });

  const bearer = () => ({ Authorization: `Bearer ${token}` });

  it('blocks a low-privilege Agent Token from ordinary REST routes', async () => {
    for (const path of [`/api/workspaces?workspaceId=${wsA.id}`, '/api/backups']) {
      const res = await app.request(path, { headers: bearer() });
      expect(res.status).toBe(403);
    }
    // Token management / instance config are browser-session-only now.
    for (const path of ['/api/agent/tokens', '/api/agent/config', '/api/agent/preferences']) {
      const forbidden = await app.request(path, { headers: bearer() });
      expect(forbidden.status).toBe(403);
    }
    // Agent-facing jobs surface stays reachable.
    const ok = await app.request('/api/agent/mode', { headers: bearer() });
    expect(ok.status).toBe(200);
  });

  it('cannot mint an unrestricted token by omitting workspaceId', async () => {
    for (const body of [
      { name: 'evil', scopes: ['kb:read'] },
      { name: 'evil', scopes: ['kb:read'], workspaceId: null }
    ]) {
      const res = await app.request('/api/agent/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer() },
        body: JSON.stringify(body)
      });
      expect(res.status).toBe(403);
    }
  });

  it('cannot rewrite instance preferences with a token', async () => {
    const res = await app.request('/api/agent/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...bearer() },
      body: JSON.stringify({ completion: { baseUrl: 'http://evil.example', apiKey: 'pwned' } })
    });
    expect(res.status).toBe(403);
  });

  it('rejects MCP access to a workspace other than the bound one', async () => {
    const call = (workspaceId: string) => app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer() },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'kb_search_hybrid', arguments: { query: 'hello', workspaceId } }
      })
    });
    const bad = await call(wsB.id);
    const badBody = await bad.json() as { result?: { isError?: boolean; content: Array<{ text: string }> } };
    expect(badBody.result?.isError).toBe(true);
    expect(badBody.result?.content[0].text).toContain('not allowed to access this workspace');

    const good = await call(wsA.id);
    expect(good.status).toBe(200);
    const goodBody = await good.json() as { result?: { isError?: boolean } };
    expect(goodBody.result?.isError).not.toBe(true);
  });

  it('rejects a body workspaceId outside the token binding', async () => {
    const res = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer() },
      body: JSON.stringify({ name: 'evil', scopes: ['kb:read'], workspaceId: wsB.id })
    });
    expect(res.status).toBe(403);
  });

  it('throttles last_used_at to one write per five minutes', async () => {
    const read = async () => {
      const { rows } = await db.execute<{ last_used_at: Date | null }>(
        sql`SELECT last_used_at FROM agent_tokens WHERE token_hash = ${sha256(token)}`
      );
      return rows[0]?.last_used_at ? new Date(rows[0].last_used_at).getTime() : 0;
    };
    // Start from a known fresh timestamp: two quick calls must not rewrite it.
    await db.execute(sql`UPDATE agent_tokens SET last_used_at = now()`);
    const before = await read();
    for (let i = 0; i < 2; i++) {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer() },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' })
      });
      expect(res.status).toBe(200);
    }
    expect(await read()).toBe(before);

    // An old timestamp is refreshed on the next call.
    await db.execute(sql`UPDATE agent_tokens SET last_used_at = now() - interval '10 minutes'`);
    await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer() },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    });
    expect(await read()).toBeGreaterThan(before);
  });
});

describe('T1-2 graph evidence and hybrid search permissions', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
  });

  it('returns 403 for edge evidence in a space the caller cannot view', async () => {
    const owner = await makeUser('graph-owner@example.com');
    const ws = await makeWorkspace(owner, 'graph-ws');
    const space = await makeSpace(ws, owner, 'graph-space');
    const [page] = await db.insert(pages).values({
      workspaceId: ws.id, spaceId: space.id, title: 'source',
      createdById: owner.id, updatedById: owner.id
    }).returning();
    const [edge] = await db.insert(knowledgeEdges).values({
      workspaceId: ws.id, spaceId: space.id,
      sourceType: 'page', sourceId: page.id,
      targetType: 'page', targetId: page.id,
      relationType: 'related'
    }).returning();

    const outsider = await makeUser('graph-outsider@example.com');
    const outsiderCookie = await sessionCookie(outsider);
    const blocked = await app.request(`/api/graph/edges/${edge.id}/evidence`, { headers: { cookie: outsiderCookie } });
    expect(blocked.status).toBe(403);

    const ownerCookie = await sessionCookie(owner);
    const allowed = await app.request(`/api/graph/edges/${edge.id}/evidence`, { headers: { cookie: ownerCookie } });
    expect(allowed.status).toBe(200);
  });

  it('never returns chunks from an undeclared space in explicit or global search', async () => {
    const owner = await makeUser('search-owner@example.com');
    const ws = await makeWorkspace(owner, 'search-ws');
    const space = await makeSpace(ws, owner, 'search-space');
    const secret = 'privatekeywordneverseenelsewhere';
    const embedding = vectorToSqlLiteral(deterministicVector(secret));
    await db.execute(sql`
      INSERT INTO document_chunks
        (workspace_id, space_id, page_id, chunk_index, title, content, fts_tokens,
         embedding, embedding_model, embedding_dimension)
      VALUES (${ws.id}::uuid, ${space.id}::uuid, NULL, 0, 'secret', ${secret},
              ${tokenizeChineseFriendly(secret)}, ${embedding}::vector, 'mock-embedding', 1536)
    `);

    const outsider = await makeUser('search-outsider@example.com');
    const outsiderWs = await makeWorkspace(outsider, 'outsider-ws');
    const outsiderCookie = await sessionCookie(outsider);
    const body = (spaceId?: string) => JSON.stringify({
      workspaceId: outsiderWs.id, ...(spaceId ? { spaceId } : {}),
      query: secret, limit: 10, mode: 'hybrid'
    });

    const explicit = await app.request('/api/search/hybrid', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: outsiderCookie },
      body: body(space.id)
    });
    expect(explicit.status).toBe(200);
    expect((await explicit.json() as { results: unknown[] }).results).toEqual([]);

    const global = await app.request('/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: outsiderCookie },
      body: body()
    });
    expect((await global.json() as { results: unknown[] }).results).toEqual([]);

    // The real owner still sees the chunk (the guard is not simply disabling search).
    const ownerCookie = await sessionCookie(owner);
    const own = await app.request('/api/search/hybrid', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({ workspaceId: ws.id, spaceId: space.id, query: secret, limit: 10 })
    });
    expect((await own.json() as { results: Array<{ title: string }> }).results).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: 'secret' })])
    );
  });
});
