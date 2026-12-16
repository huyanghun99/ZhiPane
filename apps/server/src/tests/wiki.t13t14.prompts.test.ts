import { describe, expect, it } from 'vitest';
import {
  ALL_PROMPTS,
  DOCUMENT_TYPE_CLASSIFICATION,
  OUTPUT_KNOWLEDGE_REVIEW_PROMPT,
  PROMPT_REGISTRY,
  TOPIC_EXTRACTION_PROMPT,
  TOPIC_ROUTING_PROMPT,
  TOPIC_SYNTHESIS_PROMPT,
  WIKI_DOCUMENT_TYPES,
  type TopicExtractionContext,
  type TopicRoutingContext,
  type TopicSynthesisContext
} from '@zhipane/ai';

describe('T13: document-type pre-classification in topic prompts', () => {
  it('declares the six document types', () => {
    expect(WIKI_DOCUMENT_TYPES).toEqual([
      'system_design', 'prd', 'meeting', 'study_note', 'task_output', 'snippet'
    ]);
    for (const t of WIKI_DOCUMENT_TYPES) expect(DOCUMENT_TYPE_CLASSIFICATION).toContain(t);
  });

  it('keeps system_design / prd holistic and forbids mechanical chapter splitting', () => {
    expect(DOCUMENT_TYPE_CLASSIFICATION).toContain('保持整体性');
    expect(DOCUMENT_TYPE_CLASSIFICATION).toContain('禁止按章节机械拆成多个独立主题');
    expect(DOCUMENT_TYPE_CLASSIFICATION).toContain('整体摘要');
    expect(DOCUMENT_TYPE_CLASSIFICATION).toContain('Lint');
    expect(DOCUMENT_TYPE_CLASSIFICATION).toContain('可执行任务建议');
  });

  it('does not force generic page titles as topic names', () => {
    expect(TOPIC_EXTRACTION_PROMPT.system).toContain('有效 H1');
    expect(TOPIC_EXTRACTION_PROMPT.system).toContain('泛化标签');
    expect(TOPIC_EXTRACTION_PROMPT.system).not.toContain('优先以页面主标题作为第一个候选 Topic');
  });

  it('injects the classification into extraction / routing / synthesis prompts', () => {
    for (const p of [TOPIC_EXTRACTION_PROMPT, TOPIC_ROUTING_PROMPT, TOPIC_SYNTHESIS_PROMPT]) {
      expect(p.system).toContain('前置分类');
      expect(p.system).toContain('禁止按章节机械拆成多个独立主题');
      expect(typeof p.buildUser).toBe('function');
    }
  });

  it('keeps PromptSpec<T> compatibility (optional documentType context field)', () => {
    const extraction: TopicExtractionContext = {
      pageTitle: '系统设计',
      facets: [{ label: '架构', sectionAnchor: 'a1' }],
      claims: [{ text: '模块边界', sectionAnchor: 'a1' }],
      documentType: 'system_design'
    };
    const routing: TopicRoutingContext = {
      incomingClaims: [{ id: 'c1', text: '结论', sectionAnchor: 'a1' }],
      existingTopics: [],
      pageTitle: 'PRD',
      documentType: 'prd'
    };
    const synthesis: TopicSynthesisContext = { claims: [], documentType: 'meeting' };
    expect(TOPIC_EXTRACTION_PROMPT.buildUser(extraction)).toContain('system_design');
    expect(TOPIC_ROUTING_PROMPT.buildUser(routing)).toContain('prd');
    expect(TOPIC_SYNTHESIS_PROMPT.buildUser(synthesis)).toContain('meeting');
    // Omitting the optional field must still work.
    expect(TOPIC_EXTRACTION_PROMPT.buildUser({ pageTitle: 'x', facets: [], claims: [] })).toContain('待判定');
  });

  it('keeps the mock-routable prompt versions unchanged', () => {
    expect(TOPIC_EXTRACTION_PROMPT.version).toBe('topic-extraction-v1');
    expect(TOPIC_ROUTING_PROMPT.version).toBe('topic-routing-v1');
    expect(TOPIC_SYNTHESIS_PROMPT.version).toBe('topic-synthesis-v1');
  });
});

describe('T14: output knowledge review prompt & registry', () => {
  it('declares the stable suggestion payload fields', () => {
    const s = OUTPUT_KNOWLEDGE_REVIEW_PROMPT.system;
    for (const field of [
      'hasChange', 'kind', 'targetPageId', 'targetTopicId',
      'beforeExcerpt', 'afterExcerpt', 'reason'
    ]) {
      expect(s).toContain(field);
    }
  });

  it('is registered alongside the other prompts', () => {
    expect(ALL_PROMPTS).toContain(OUTPUT_KNOWLEDGE_REVIEW_PROMPT);
    expect(PROMPT_REGISTRY['output-knowledge-review']).toBe(OUTPUT_KNOWLEDGE_REVIEW_PROMPT);
    expect(PROMPT_REGISTRY['topic-extraction']).toBe(TOPIC_EXTRACTION_PROMPT);
  });
});
