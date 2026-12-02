import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import { cleanDb, makeUser, makeWorkspace, makeSpace, sessionCookie } from './test-utils';

const MARKDOWN = [
  '# 接口清单',
  '',
  '| 字段 | 类型 |',
  '| --- | --- |',
  '| id | uuid |',
  '| title | string |',
  '',
  '正文段落。'
].join('\n');

describe('MCP Markdown/table writes', () => {
  let app: ReturnType<typeof createApp>;
  let headers: Record<string, string>;
  let workspaceId: string;
  let spaceId: string;

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    const user = await makeUser();
    const ws = await makeWorkspace(user, 'Markdown 知识库');
    const sp = await makeSpace(ws, user, '接口');
    workspaceId = ws.id;
    spaceId = sp.id;

    const cookie = await sessionCookie(user);
    const tokenRes = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'md-test', scopes: ['kb:read', 'kb:write'], workspaceId: ws.id })
    });
    const { token } = await tokenRes.json() as { token: string };
    headers = { 'content-type': 'application/json', Authorization: `Bearer ${token}` };
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const res = await app.request('/mcp', {
      method: 'POST', headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(body.result?.isError).not.toBe(true);
    return JSON.parse(body.result!.content[0].text) as any;
  }

  it('creates a page from markdown with a real table node', async () => {
    const created = await callTool('kb_create_page', {
      spaceId, title: '接口清单', markdown: MARKDOWN, workspaceId
    });
    const doc = created.page.contentJson;
    expect(doc.type).toBe('doc');
    expect(doc.content.map((n: any) => n.type)).toEqual(['heading', 'table', 'paragraph']);
    expect(doc.content[1].content[0].content[1].content[0].content[0].text).toBe('类型');
    expect(created.page.textContent).toContain('uuid');
  });

  it('inserts a compact table block', async () => {
    const created = await callTool('kb_create_page', {
      spaceId, title: '空页面', workspaceId
    });
    await callTool('kb_insert_blocks', {
      pageId: created.page.id,
      blocks: [{ type: 'table', header: ['A', 'B'], rows: [['1', '2']] }]
    });
    const reloaded = await callTool('kb_get_page', { pageId: created.page.id, workspaceId });
    const doc = reloaded.page.contentJson;
    expect(doc.content[0].type).toBe('table');
    expect(doc.content[0].content[0].content[0].type).toBe('tableHeader');
  });
});
