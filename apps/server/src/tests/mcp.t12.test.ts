import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import { hasComplexBlocks, proseMirrorToMarkdown } from '../utils/markdown';
import { schemas, toolDescriptors } from '../mcp/tools';
import { cleanDb, makeUser, makeWorkspace, makeSpace, sessionCookie } from './test-utils';

const UUID = '00000000-0000-4000-8000-000000000001';

const RICH_DOC = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '标题' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: '这是 ' },
        { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
        { type: 'text', text: '、' },
        { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
        { type: 'text', text: '、' },
        { type: 'text', text: '代码', marks: [{ type: 'code' }] },
        { type: 'text', text: '与 ' },
        { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
        { type: 'text', text: '。' }
      ]
    },
    {
      type: 'bulletList',
      content: [{
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '无序一' }] }]
      }]
    },
    {
      type: 'orderedList',
      attrs: { start: 3 },
      content: [{
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '有序三' }] }]
      }]
    },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem', attrs: { checked: true },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '完成项' }] }]
        },
        {
          type: 'taskItem', attrs: { checked: false },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '待办项' }] }]
        }
      ]
    },
    {
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用内容' }] }]
    },
    { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'const a = 1;' }] },
    { type: 'mermaid', attrs: { id: 'm1', code: 'graph TD; A-->B;' } },
    { type: 'mathBlock', attrs: { id: 'math1', latex: 'E = mc^2' } },
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '字段' }] }] },
            { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '类型' }] }] }
          ]
        },
        {
          type: 'tableRow',
          content: [
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'id' }] }] },
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'uuid' }] }] }
          ]
        }
      ]
    },
    { type: 'excalidraw', attrs: { id: 'ex1', elements: [], appState: {}, files: {} } },
    { type: 'drawio', attrs: { id: 'dr1', xml: '<mxGraphModel/>' } }
  ]
};

describe('proseMirrorToMarkdown', () => {
  it('converts headings, inline marks, lists, quotes and code', () => {
    const md = proseMirrorToMarkdown(RICH_DOC);
    expect(md).toContain('# 标题');
    expect(md).toContain('**加粗**');
    expect(md).toContain('*斜体*');
    expect(md).toContain('`代码`');
    expect(md).toContain('[链接](https://example.com)');
    expect(md).toContain('- 无序一');
    expect(md).toContain('3. 有序三');
    expect(md).toContain('- [x] 完成项');
    expect(md).toContain('- [ ] 待办项');
    expect(md).toContain('> 引用内容');
    expect(md).toContain('```js\nconst a = 1;\n```');
  });

  it('emits fenced mermaid, KaTeX math and GFM tables', () => {
    const md = proseMirrorToMarkdown(RICH_DOC);
    expect(md).toContain('```mermaid\ngraph TD; A-->B;\n```');
    expect(md).toContain('$$\nE = mc^2\n$$');
    expect(md).toContain('| 字段 | 类型 |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| id | uuid |');
  });

  it('never silently drops custom blocks', () => {
    const md = proseMirrorToMarkdown(RICH_DOC);
    expect(md).toContain('<!-- zhipane:block type="excalidraw" id="ex1" -->');
    expect(md).toContain('<!-- zhipane:block type="drawio" id="dr1" -->');
  });

  it('handles empty/non-doc input without throwing', () => {
    expect(proseMirrorToMarkdown(null)).toBe('');
    expect(proseMirrorToMarkdown({ type: 'doc', content: [] })).toBe('');
  });
});

describe('hasComplexBlocks', () => {
  it('detects rich/complex blocks that markdown cannot round-trip', () => {
    expect(hasComplexBlocks({
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }]
    })).toBe(false);
    for (const type of ['excalidraw', 'drawio', 'table', 'mermaid', 'math', 'mathBlock']) {
      expect(hasComplexBlocks({ type: 'doc', content: [{ type }] })).toBe(true);
    }
    expect(hasComplexBlocks({
      type: 'doc', content: [{
        type: 'paragraph', content: [{ type: 'mathInline', attrs: { latex: 'x' } }]
      }]
    })).toBe(true);
  });
});

describe('MCP T12 tool registration and schemas', () => {
  it('registers the consolidated task tools', () => {
    const names = toolDescriptors().map((t) => t.name);
    for (const name of [
      'tasks_list', 'tasks_get', 'projects_get', 'calendar_get_feed_url',
      'tasks_create', 'tasks_update', 'tasks_manage', 'tasks_submit_output'
    ]) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('tasks_get_context');
  });

  it('parses new arguments including markdown force-overwrite safeguards', () => {
    expect(schemas.tasks_get.parse({ taskId: UUID }).includeContext).toBe(false);
    expect(schemas.projects_get.parse({ projectId: UUID }).projectId).toBe(UUID);
    expect(schemas.tasks_manage.parse({
      action: 'link_page', taskId: UUID, pageId: UUID, relationType: 'output'
    }).relationType).toBe('output');
    expect(schemas.tasks_manage.parse({
      action: 'unlink_page', taskId: UUID, pageId: UUID, relationType: 'output'
    }).action).toBe('unlink_page');
    expect(() => schemas.tasks_manage.parse({
      action: 'link_page', taskId: UUID, relationType: 'output'
    })).toThrow();

    const output = schemas.tasks_submit_output.parse({
      taskId: UUID, title: '产出', markdown: '# 结论', markDone: true
    });
    expect(output.markDone).toBe(true);
    expect(output.blocks).toBeUndefined();

    const overwrite = schemas.kb_update_page.parse({
      pageId: UUID, contentVersion: 3, markdown: '# 覆盖', forceOverwrite: true
    });
    expect(overwrite.forceOverwrite).toBe(true);
    expect(schemas.kb_get_page.parse({ pageId: UUID }).includeMarkdown).toBe(true);
  });

  it('accepts structured blocks on kb_update_page', () => {
    const v = schemas.kb_update_page.parse({
      pageId: UUID, contentVersion: 1, blocks: [{ type: 'paragraph', text: '结构化写入' }]
    });
    expect(v.blocks?.[0]).toMatchObject({ type: 'paragraph', text: '结构化写入' });
  });
});

describe('MCP T12 markdown read + complex-block overwrite guard', () => {
  let app: ReturnType<typeof createApp>;
  let headers: Record<string, string>;
  let workspaceId: string;
  let spaceId: string;

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    const user = await makeUser();
    const ws = await makeWorkspace(user, 'T12 知识库');
    const sp = await makeSpace(ws, user, '任务产出');
    workspaceId = ws.id;
    spaceId = sp.id;

    const cookie = await sessionCookie(user);
    const tokenRes = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 't12-test', scopes: ['kb:read', 'kb:write'], workspaceId: ws.id })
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

  async function callToolExpectError(name: string, args: Record<string, unknown>) {
    const res = await app.request('/mcp', {
      method: 'POST', headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name, arguments: args }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(body.result?.isError).toBe(true);
    return body.result!.content[0].text;
  }

  it('returns markdown from kb_get_page and blocks markdown-only overwrite of rich pages', async () => {
    const created = await callTool('kb_create_page', {
      spaceId, title: '富块页面', workspaceId,
      blocks: [{ type: 'mermaid', code: 'graph TD; A-->B;' }]
    });
    const pageId = created.page.id;

    const read = await callTool('kb_get_page', { pageId, workspaceId });
    expect(read.page.contentJson.content[0].type).toBe('mermaid');
    expect(read.markdown).toContain('```mermaid\ngraph TD; A-->B;\n```');

    const version = read.page.contentVersion;
    const err = await callToolExpectError('kb_update_page', {
      pageId, contentVersion: version, markdown: '# 覆盖'
    });
    expect(err).toContain('Target page contains rich/complex blocks');
    expect(err).toContain('forceOverwrite=true');

    const forced = await callTool('kb_update_page', {
      pageId, contentVersion: version, markdown: '# 覆盖', forceOverwrite: true
    });
    expect(forced.page.contentVersion).toBe(version + 1);

    const after = await callTool('kb_get_page', { pageId, workspaceId });
    expect(after.markdown).toContain('# 覆盖');
  });
});
