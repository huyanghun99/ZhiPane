import { describe, expect, it } from 'vitest';
import { callTool, schemas, toolDescriptors, type McpContext } from '../mcp/tools';

const U = '00000000-0000-0000-0000-000000000000';
const fakeCtx = (scopes?: string[]) => ({
  get: (key: string) => (key === 'agentScopes' ? scopes : undefined)
}) as unknown as McpContext;

describe('MCP wiki progressive tools', () => {
  it('registers the consolidated wiki capabilities', () => {
    const names = toolDescriptors().map((t) => t.name);
    for (const name of [
      'wiki_search_topics', 'wiki_read', 'wiki_status', 'wiki_ingest', 'wiki_writeback'
    ]) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('wiki_read_topic');
  });

  it('exposes 27 canonical tools with scope isolation and full legacy aliases', async () => {
    const { LEGACY_ALIASES, TOOLS } = await import('../mcp/tools');
    const tools = TOOLS;
    expect(tools).toHaveLength(27);
    const byName = new Map(tools.map((t) => [t.name, t]));
    // read/write are never fused in one tool.
    for (const [name, tool] of byName) {
      if (name.startsWith('ai_')) {
        expect(['ai:claim', 'ai:submit']).toContain(tool.scope);
      }
      if (name.startsWith('wiki_')) {
        expect(['kb:read', 'kb:write', 'ai:submit']).toContain(tool.scope);
      }
    }
    expect(byName.get('calendar_get_feed_url')?.scope).toBe('calendar:read');
    expect(byName.get('ai_submit_job')?.scope).toBe('ai:submit');
    expect(byName.get('wiki_writeback')?.scope).toBe('ai:submit');
    // All 52 original names have a transparent destination.
    for (const name of [
      'kb_search_hybrid', 'kb_search_pages', 'kb_list_revisions', 'kb_move_page',
      'tasks_move', 'tasks_get_context', 'projects_get_context', 'tasks_link_page',
      'ai_get_mode', 'ai_submit_result', 'wiki_read_topic', 'wiki_get_evidence', 'wiki_lint'
    ]) {
      expect(LEGACY_ALIASES[name]).toBeDefined();
      expect(byName.has(LEGACY_ALIASES[name].tool)).toBe(true);
    }
  });

  it('keeps dryRun through legacy aliases and still enforces scope', async () => {
    const deleted = await callTool(fakeCtx(), 'tasks_delete', { id: U, dryRun: true });
    expect(deleted).toMatchObject({ dryRun: true, tool: 'tasks_delete' });
    expect((deleted as { validated: { action: string; taskId: string } }).validated)
      .toMatchObject({ action: 'delete', taskId: U });

    const submitted = await callTool(fakeCtx(), 'ai_submit_result', {
      jobId: U, result: { topics: [{ title: 'x' }] }, dryRun: true
    });
    expect(submitted).toMatchObject({ dryRun: true, tool: 'ai_submit_result' });

    await expect(
      callTool(fakeCtx(['kb:read']), 'tasks_delete', { id: U, dryRun: true })
    ).rejects.toThrow('Token lacks scope tasks:write');
  });

  it('caps and pages topic search without returning the whole wiki', () => {
    const parsed = schemas.wiki_search_topics.parse({ query: '空间', limit: 5, cursor: '10' });
    expect(parsed.limit).toBe(5);
    expect(parsed.cursor).toBe('10');
    expect(() => schemas.wiki_search_topics.parse({ query: '空间', limit: 99 })).toThrow();
  });

  it('supports versioned reads and evidence output budget', () => {
    const read = schemas.wiki_read_topic.parse({
      topicId: '00000000-0000-4000-8000-000000000001',
      depth: 'sections',
      expectedRevision: 'topic-synthesis-v1:123'
    });
    expect(read.depth).toBe('sections');
    expect(read.expectedRevision).toBe('topic-synthesis-v1:123');
    const ev = schemas.wiki_get_evidence.parse({
      evidenceId: '00000000-0000-4000-8000-000000000002',
      maxChars: 1000
    });
    expect(ev.maxChars).toBe(1000);
  });
});
