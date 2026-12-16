import { describe, expect, it } from 'vitest';
import { schemas, toolDescriptors } from '../mcp/tools';

describe('MCP wiki progressive tools', () => {
  it('registers the five wiki capabilities', () => {
    const names = toolDescriptors().map((t) => t.name);
    for (const name of [
      'wiki_search_topics', 'wiki_read_topic', 'wiki_get_evidence',
      'wiki_ingest', 'wiki_get_job'
    ]) {
      expect(names).toContain(name);
    }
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
