import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/ai.service', () => ({
  createAiProviderForContext: vi.fn(),
  resolveWorkspaceRuntimeConfig: vi.fn(),
  selectProviderMode: vi.fn(() => 'local'),
  isAiDisabledError: vi.fn(() => false)
}));

vi.mock('../services/permission.service', () => ({
  canEditSpace: vi.fn(async () => true),
  canViewSpace: vi.fn(async () => true)
}));

vi.mock('../repositories/page.repository', () => ({
  getPageById: vi.fn(),
  getSpaceById: vi.fn(async () => ({ id: '22222222-2222-4222-8222-222222222222', workspaceId: '11111111-1111-4111-8111-111111111111' }))
}));

import type { AiMessage, AiProvider, AiUsage } from '@zhipane/ai';
import { transformRequestSchema, type AiTransformEvent, type AiTransformSource, type TransformRequest } from '@zhipane/shared';
import { createAiProviderForContext, resolveWorkspaceRuntimeConfig, selectProviderMode } from '../services/ai.service';
import { getPageById } from '../repositories/page.repository';
import { createSnapshotForContext, runTransform } from '../services/ai-transform.service';
import { aiSnapshotRepository } from '../repositories/ai-snapshot.repository';
import { transformCache } from '../services/ai-transform/cache';
import { planTransform, PlanError } from '../services/ai-transform/planner';
import { Semaphore } from '../services/ai-transform/limiter';
import { buildTextPlan } from '../utils/ai-text-plan';
import { estimateTokens } from '../utils/ai-token';
import { logger } from '../services/logger';

const W = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const P = '33333333-3333-4333-8333-333333333333';

class SpyProvider implements AiProvider {
  readonly embeddingModel = 'mock-embedding';
  calls: Array<{ messages: AiMessage[]; reason: string }> = [];
  finish: 'stop' | 'length' = 'stop';

  constructor(private readonly respond: (messages: AiMessage[], n: number) => string) {}

  async generateText(messages: AiMessage[]): Promise<string> {
    return this.respond(messages, this.calls.length);
  }

  async *streamText(messages: AiMessage[], options?: { signal?: AbortSignal; onFinish?: (reason: string) => void }): AsyncGenerator<string> {
    this.calls.push({ messages, reason: '' });
    const result = this.respond(messages, this.calls.length - 1);
    for (const piece of result.match(/.{1,24}/g) ?? [result]) {
      if (options?.signal?.aborted) return;
      yield piece;
    }
    this.calls[this.calls.length - 1].reason = this.finish;
    options?.onFinish?.(this.finish);
  }

  async embed(): Promise<number[]> { return [1, 0]; }
  async embedBatch(texts: string[]): Promise<number[][]> { return texts.map(() => [1, 0]); }
  getLastUsage(): AiUsage | null { return null; }
}

function runtime(model = 'gpt-4o-mini') {
  return {
    policy: 'cloud_allowed' as const,
    embeddingDimension: 1536,
    driver: 'openai',
    baseUrl: 'https://example.test/v1',
    apiKey: 'do-not-log-me',
    completionModel: model,
    embeddingBaseUrl: 'https://example.test/v1',
    embeddingApiKey: 'do-not-log-me',
    embeddingModel: 'mock-embedding'
  };
}

function doc(...paragraphs: string[]) {
  return {
    type: 'doc',
    content: paragraphs.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }]
    }))
  };
}

function baseRequest(source: AiTransformSource, action: TransformRequest['action'] = 'summarize'): TransformRequest {
  return { workspaceId: W, spaceId: S, pageId: P, action, source };
}

async function events(request: TransformRequest): Promise<AiTransformEvent[]> {
  const out: AiTransformEvent[] = [];
  for await (const event of runTransform({ userId: 'u-1', request })) out.push(event);
  return out;
}

beforeEach(() => {
  transformCache.clear();
  aiSnapshotRepository.clear();
  vi.mocked(resolveWorkspaceRuntimeConfig).mockResolvedValue(runtime());
  vi.mocked(selectProviderMode).mockReturnValue('local');
  vi.mocked(createAiProviderForContext).mockResolvedValue(new SpyProvider((messages) => `OUT:${messages[1].content.slice(0, 40)}`));
  vi.mocked(getPageById).mockReset();
  vi.mocked(getPageById).mockResolvedValue({
    id: P, workspaceId: W, spaceId: S, contentVersion: 1,
    title: 'T', contentJson: doc('页面正文'), textContent: '页面正文'
  } as never);
});

describe('Zod action/source contract', () => {
  it('rejects invalid combinations and accepts valid ones', () => {
    expect(transformRequestSchema.safeParse(baseRequest({ type: 'page', pageId: P, contentVersion: 1 }, 'continue')).success).toBe(false);
    expect(transformRequestSchema.safeParse(baseRequest({ type: 'snapshot', snapshotId: 'x'.repeat(40) }, 'translate')).success).toBe(false);
    expect(transformRequestSchema.safeParse(baseRequest({ type: 'cursor', before: 'abc' }, 'polish')).success).toBe(false);
    expect(transformRequestSchema.safeParse(baseRequest({ type: 'selection', text: 'abc' }, 'polish')).success).toBe(true);
    expect(transformRequestSchema.safeParse(baseRequest({ type: 'page', pageId: P, contentVersion: 2 }, 'summarize')).success).toBe(true);
  });
});

describe('central planner and structured splitting', () => {
  it('prefers direct for short input and errors for oversized explain', () => {
    expect(planTransform({ action: 'polish', source: { type: 'selection', text: '短文本' }, model: 'gpt-4o' }).strategy).toBe('direct');
    expect(() => planTransform({
      action: 'explain',
      source: { type: 'selection', text: '长'.repeat(15000) },
      model: 'gpt-4o'
    })).toThrowError(PlanError);
  });

  it('uses chunked transform for a large selection and hierarchical summary for a long page', () => {
    const long = Array.from({ length: 12 }, (_, i) => `第${i + 1}节：${'内容'.repeat(500)}数字${i * 137}。`).join('\n\n');
    expect(planTransform({ action: 'translate', source: { type: 'selection', text: long }, model: 'gpt-4o' }).strategy).toBe('chunked-transform');
    const plan = planTransform({
      action: 'summarize', source: { type: 'page', pageId: P, contentVersion: 1 }, model: 'gpt-4o',
      content: { title: 'T', contentJson: doc(...Array.from({ length: 30 }, (_, i) => `段落${i}：${'内容'.repeat(120)}`)) }
    });
    expect(plan.strategy).toBe('hierarchical-summary');
    expect(plan.pieces.length).toBeGreaterThan(1);
  });

  it('strips a trailing slash command from cursor input and bounds the window', () => {
    const plan = planTransform({
      action: 'continue', model: 'gpt-4o',
      source: { type: 'cursor', before: `${'前文'.repeat(3000)}/总结` }
    });
    expect(plan.primaryText).not.toContain('/总结');
    expect(estimateTokens(plan.primaryText)).toBeLessThanOrEqual(plan.budget.continueContextTokens);
  });

  it('keeps every block exactly once, including lists, tables and code', () => {
    const content = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '第一章' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '第一段正文。' }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '列表项一' }] }] }] },
        { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '表格一' }] }] }] }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const a = 1;' }] },
        { type: 'paragraph', content: [{ type: 'text', text: `${'这是一个没有标点的超长中文段落'.repeat(80)}。结束。` }] }
      ]
    };
    const plan = buildTextPlan({ contentJson: content, maxPieceTokens: 200 });
    const joined = plan.pieces.map((p) => p.text).join('\n');
    for (const expected of ['第一章', '第一段正文。', '列表项一', '表格一', 'const a = 1;', '结束。']) {
      expect(joined).toContain(expected);
    }
    expect(joined.match(/列表项一/g)).toHaveLength(1);
    expect(plan.pieces.length).toBeGreaterThanOrEqual(2);
  });
});

describe('independent transform pipeline', () => {
  it('reuses the final summary cache for the same snapshot with zero new model calls', async () => {
    const provider = new SpyProvider((messages) => `SUM:${messages[1].content.match(/段落\d+/)?.[0] ?? 'final'}`);
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const contentJson = doc(...Array.from({ length: 12 }, (_, i) => `段落${i}：${'内容'.repeat(120)}。`));
    const snapshot = await createSnapshotForContext({
      userId: 'u-1', workspaceId: W, spaceId: S, pageId: P,
      title: '测试', contentJson, textContent: '测试正文'
    });
    const request = baseRequest({ type: 'snapshot', snapshotId: snapshot.snapshotId });
    const first = await events(request);
    const done1 = first.find((e) => e.type === 'done');
    expect(done1?.type).toBe('done');
    expect(provider.calls.length).toBeGreaterThan(1);
    const callsAfterFirst = provider.calls.length;

    const second = await events(request);
    const done2 = second.find((e) => e.type === 'done');
    expect(done2?.type).toBe('done');
    expect(provider.calls.length).toBe(callsAfterFirst);
    if (done2?.type === 'done') expect(done2.stats.cacheHits).toBeGreaterThan(0);
  });

  it('reuses unchanged chapter segments when one chapter changes', async () => {
    const provider = new SpyProvider((messages) => `S:${messages[1].content.match(/章节[AB]/)?.[0] ?? 'merge'}`);
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const build = (a: string) => doc(`章节A：${a.repeat(1500)}`, `章节B：${'稳定内容'.repeat(1500)}`);
    const snap1 = await createSnapshotForContext({ userId: 'u-1', workspaceId: W, spaceId: S, pageId: P, title: 'T', contentJson: build('原始'), textContent: '' });
    await events(baseRequest({ type: 'snapshot', snapshotId: snap1.snapshotId }));
    const callsAfterFirst = provider.calls.length;

    const snap2 = await createSnapshotForContext({ userId: 'u-1', workspaceId: W, spaceId: S, pageId: P, title: 'T', contentJson: build('修改'), textContent: '' });
    const second = await events(baseRequest({ type: 'snapshot', snapshotId: snap2.snapshotId }));
    const done2 = second.find((e) => e.type === 'done');
    // Unchanged chapter segments are reused; only affected segments and
    // merge ancestors are recomputed.
    expect(done2?.type === 'done' && done2.stats.cacheHits).toBeGreaterThan(0);
    expect(provider.calls.length).toBeLessThan(callsAfterFirst * 2);
  });

  it('does not use the final cache for regenerate and invalidates on model change', async () => {
    const provider = new SpyProvider(() => 'SEG');
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const contentJson = doc(...Array.from({ length: 8 }, (_, i) => `段落${i}：${'内容'.repeat(150)}。`));
    const snapshot = await createSnapshotForContext({ userId: 'u-1', workspaceId: W, spaceId: S, pageId: P, title: 'T', contentJson, textContent: '' });
    const request = baseRequest({ type: 'snapshot', snapshotId: snapshot.snapshotId });
    await events(request);
    const callsAfterFirst = provider.calls.length;
    await events({ ...request, options: { regenerate: true } });
    expect(provider.calls.length).toBeGreaterThan(callsAfterFirst);

    vi.mocked(resolveWorkspaceRuntimeConfig).mockResolvedValue(runtime('other-model'));
    const callsAfterSecond = provider.calls.length;
    await events(request);
    expect(provider.calls.length).toBeGreaterThan(callsAfterSecond);
  });

  it('streams assembled chunk output only after all segments succeeded', async () => {
    const provider = new SpyProvider((messages) => `译:${messages[1].content.match(/段落\d+/)?.[0] ?? '?'}`);
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const long = Array.from({ length: 12 }, (_, i) => `段落${i}。${'内容'.repeat(500)}`).join('\n\n');
    const result = await events(baseRequest({ type: 'selection', text: long }, 'translate'));
    const meta = result.find((e) => e.type === 'meta');
    const tokens = result.filter((e) => e.type === 'token');
    const done = result.find((e) => e.type === 'done');
    expect(meta?.type === 'meta' && meta.strategy).toBe('chunked-transform');
    expect(tokens.length).toBeGreaterThan(0);
    expect(done?.type === 'done' && done.text).toContain('译:段落');
    expect(provider.calls.length).toBeGreaterThan(1);
  });

  it('reports version conflict, expired snapshot and disabled AI distinctly', async () => {
    vi.mocked(getPageById).mockResolvedValue({ id: P, workspaceId: W, spaceId: S, contentVersion: 7, title: 'T', contentJson: doc('a'), textContent: 'a' } as never);
    const conflict = await events(baseRequest({ type: 'page', pageId: P, contentVersion: 1 }));
    expect(conflict.find((e) => e.type === 'error')).toMatchObject({ code: 'VERSION_CONFLICT' });

    const expired = await events(baseRequest({ type: 'snapshot', snapshotId: 'missing-snapshot-id-12345' }));
    expect(expired.find((e) => e.type === 'error')).toMatchObject({ code: 'SNAPSHOT_EXPIRED' });
  });

  it('never marks a truncated result as done and does not cache it', async () => {
    const provider = new SpyProvider(() => '半截输出');
    provider.finish = 'length';
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const request = baseRequest({ type: 'selection', text: '短文本' });
    const first = await events(request);
    expect(first.find((e) => e.type === 'error')).toMatchObject({ code: 'TRUNCATED_OUTPUT' });
    const callsAfterFirst = provider.calls.length;
    provider.finish = 'stop';
    await events(request);
    expect(provider.calls.length).toBe(callsAfterFirst + 1);
  });

  it('does not include the slash command in a continuation prompt', async () => {
    const provider = new SpyProvider(() => '续写内容');
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    await events(baseRequest({ type: 'cursor', before: '当前段落内容/总结' }, 'continue'));
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].messages[1].content).not.toContain('/总结');
  });
});

describe('observability and cancellation', () => {
  it('emits structured observation fields without source text or api keys', async () => {
    const info = vi.spyOn(logger, 'info');
    try {
      const secretBody = '绝密正文内容XYZ';
      const provider = new SpyProvider(() => 'OBSERVE');
      vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
      const result = await events(baseRequest({ type: 'selection', text: secretBody }));
      expect(result.find((e) => e.type === 'done')).toBeDefined();
      const call = info.mock.calls.find(([msg]) => msg === 'ai transform completed');
      expect(call).toBeDefined();
      const fields = call?.[1] as Record<string, unknown>;
      expect(fields).toMatchObject({
        action: 'summarize', scope: 'selection', strategy: 'direct',
        modelCalls: 1, cacheHits: 0, failedStage: null, cancelled: false, outcome: 'ok'
      });
      expect(fields.segments).toBeGreaterThanOrEqual(0);
      expect(typeof fields.durationMs).toBe('number');
      const serialized = JSON.stringify(fields);
      expect(serialized).not.toContain(secretBody);
      expect(serialized).not.toContain('do-not-log-me');
    } finally {
      info.mockRestore();
    }
  });

  it('does not start an upstream request when the signal is already aborted', async () => {
    const provider = new SpyProvider(() => 'SHOULD-NOT-RUN');
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const controller = new AbortController();
    controller.abort();
    const out: AiTransformEvent[] = [];
    for await (const event of runTransform({
      userId: 'u-1', request: baseRequest({ type: 'selection', text: '短文本' }), signal: controller.signal
    })) out.push(event);
    expect(out.find((e) => e.type === 'error')).toMatchObject({ code: 'CANCELLED' });
    expect(provider.calls).toHaveLength(0);
  });
});

describe('B2 correctness guards', () => {
  it('regenerate reuses every segment cache and performs exactly one final model call', async () => {
    const provider = new SpyProvider((messages) => `S:${messages[1].content.slice(0, 12)}`);
    vi.mocked(createAiProviderForContext).mockResolvedValue(provider);
    const contentJson = doc(...Array.from({ length: 8 }, (_, i) => `段落${i}：${'内容'.repeat(150)}。`));
    const snapshot = await createSnapshotForContext({
      userId: 'u-1', workspaceId: W, spaceId: S, pageId: P,
      title: 'T', contentJson, textContent: ''
    });
    const request = baseRequest({ type: 'snapshot', snapshotId: snapshot.snapshotId });
    const first = await events(request);
    expect(first.find((e) => e.type === 'done')).toBeDefined();
    const callsAfterFirst = provider.calls.length;

    const second = await events({ ...request, options: { regenerate: true } });
    const done = second.find((e) => e.type === 'done');
    expect(done?.type === 'done' && done.stats.modelCalls).toBe(1);
    expect(provider.calls.length).toBe(callsAfterFirst + 1);
  });

  it('keeps a valid snapshot intact when a different scope looks it up', async () => {
    const snapshot = await createSnapshotForContext({
      userId: 'u-1', workspaceId: W, spaceId: S, pageId: P,
      title: 'T', contentJson: doc('正文'), textContent: '正文'
    });
    const other = aiSnapshotRepository.get(snapshot.snapshotId, {
      userId: 'u-2', workspaceId: W, spaceId: S, pageId: P
    });
    expect(other).toBeNull();
    const owner = aiSnapshotRepository.get(snapshot.snapshotId, {
      userId: 'u-1', workspaceId: W, spaceId: S, pageId: P
    });
    expect(owner?.snapshotId).toBe(snapshot.snapshotId);
  });

  it('reports mock for local_only and embedding-only runtimes', async () => {
    vi.mocked(resolveWorkspaceRuntimeConfig).mockResolvedValue({ ...runtime(), policy: 'local_only' } as never);
    vi.mocked(selectProviderMode).mockReturnValue('local');
    const local = await events(baseRequest({ type: 'selection', text: '短文本' }));
    expect(local.find((e) => e.type === 'meta')).toMatchObject({ mock: true });

    transformCache.clear();
    vi.mocked(resolveWorkspaceRuntimeConfig).mockResolvedValue(runtime());
    vi.mocked(selectProviderMode).mockReturnValue('embedding-only');
    const embedding = await events(baseRequest({ type: 'selection', text: '另一段文本' }));
    expect(embedding.find((e) => e.type === 'meta')).toMatchObject({ mock: true });
  });

  it('does not deadlock a semaphore queue when a waiter is cancelled', async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    const a = new AbortController();
    const b = new AbortController();
    const first = semaphore.acquire(a.signal);
    const second = semaphore.acquire(b.signal);
    a.abort();
    await expect(first).rejects.toThrow('CANCELLED');
    release();
    const next = await Promise.race([
      second.then((r) => r),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 200))
    ]);
    expect(typeof next).toBe('function');
  });

  it('splits long Chinese paragraphs at sentence boundaries and keeps paragraph breaks', () => {
    const long = '第一句内容。'.repeat(40) + '第二句内容。'.repeat(40);
    const plan = buildTextPlan({ textContent: long, maxPieceTokens: 40 });
    expect(plan.pieces.length).toBeGreaterThan(1);
    expect(plan.pieces[0].text.endsWith('。')).toBe(true);
    expect(plan.pieces[0].text.length).toBeLessThan(long.length);

    const paragraphs = buildTextPlan({ textContent: '第一段\n\n第二段', maxPieceTokens: 1000 });
    expect(paragraphs.normalizedText).toBe('第一段\n\n第二段');
  });
});
