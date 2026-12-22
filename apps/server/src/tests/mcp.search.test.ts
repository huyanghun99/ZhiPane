import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { createApp } from '../app';
import { db, cleanDb, makeUser, makeWorkspace, makeSpace, sessionCookie } from './test-utils';
import { deterministicVector, vectorToSqlLiteral } from '../services/ai.service';
import { tokenizeChineseFriendly } from '../utils/text';

const QUERY = '燃气鸿蒙';
const CONTENT = '燃气鸿蒙底座由模组、平台与生态合作组成，商业模式是品牌授权与独立运营。';

describe('MCP knowledge retrieval tools', () => {
  let app: ReturnType<typeof createApp>;
  let headers: Record<string, string>;
  let workspaceId: string;
  let spaceId: string;

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    const user = await makeUser();
    const ws = await makeWorkspace(user, '检索知识库');
    const sp = await makeSpace(ws, user, '索引恢复');
    workspaceId = ws.id;
    spaceId = sp.id;

    const embedding = vectorToSqlLiteral(deterministicVector(QUERY));
    await db.execute(sql`
      INSERT INTO document_chunks
        (workspace_id, space_id, page_id, chunk_index, title, content, fts_tokens,
         embedding, embedding_model, embedding_dimension)
      VALUES
        (${ws.id}::uuid, ${sp.id}::uuid, NULL, 0, '燃气鸿蒙底座',
         ${CONTENT}, ${tokenizeChineseFriendly(CONTENT)},
         ${embedding}::vector, 'mock-embedding', 1536)
    `);

    const cookie = await sessionCookie(user);
    const tokenRes = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'mcp-test', scopes: ['kb:read'], workspaceId: ws.id })
    });
    expect(tokenRes.status).toBe(201);
    const { token } = await tokenRes.json() as { token: string };
    headers = { 'content-type': 'application/json', Authorization: `Bearer ${token}` };
  });

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
      error?: unknown;
    };
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).not.toBe(true);
    return JSON.parse(body.result!.content[0].text) as Record<string, any>;
  }

  it('lists the new retrieval tools', async () => {
    const res = await app.request('/mcp', {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    const body = await res.json() as { result: { tools: Array<{ name: string }> } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'kb_browse', 'kb_get_page', 'kb_search', 'kb_rag_ask', 'kb_manage_page'
    ]));
    expect(names).toHaveLength(27);
    expect(names).not.toContain('kb_search_hybrid');
  });

  it('runs every retrieval mode through the single kb_search tool', async () => {
    for (const mode of ['fulltext', 'semantic', 'hybrid']) {
      const result = await callTool('kb_search', { mode, query: QUERY, workspaceId });
      expect(result.mode).toBe(mode);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: '燃气鸿蒙底座' })
      ]));
    }
    const substring = await callTool('kb_search', { mode: 'substring', query: '燃气鸿蒙', workspaceId });
    expect(substring.mode).toBe('substring');
    expect(substring.pages).toBeDefined();
  });

  it('keeps old tool names callable as compatibility aliases', async () => {
    const legacy = await callTool('kb_search_hybrid', { query: QUERY, workspaceId });
    expect(legacy.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: '燃气鸿蒙底座' })
    ]));
  });

  it('answers with citations and persists a RAG session', async () => {
    const answer = await callTool('kb_rag_ask', { query: QUERY, workspaceId, spaceId });
    expect(typeof answer.answer).toBe('string');
    expect(answer.answer.length).toBeGreaterThan(0);
    expect(Array.isArray(answer.citations)).toBe(true);
    expect(answer.citations.length).toBeGreaterThan(0);
    expect(answer.sessionId).toMatch(/^[0-9a-f-]{36}$/i);

    const sessions = await db.execute(sql`SELECT id FROM rag_sessions WHERE id = ${answer.sessionId}::uuid`);
    expect(sessions.rows).toHaveLength(1);
  });

  it('rejects a space from another workspace', async () => {
    const otherUser = await makeUser();
    const otherWs = await makeWorkspace(otherUser, '另一个知识库');
    const otherSpace = await makeSpace(otherWs, otherUser, '另一个空间');

    const res = await app.request('/mcp', {
      method: 'POST', headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'kb_search',
          arguments: { mode: 'hybrid', query: QUERY, workspaceId, spaceId: otherSpace.id }
        }
      })
    });
    const body = await res.json() as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('Space not found');
  });
});
