import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MockAiProvider, OpenAICompatibleProvider, mockKeyPointTitle, mockTopicTitle
} from './provider';

// Phase G (S2): the OpenAI-compatible provider must never hang forever and
// must tolerate a single transient upstream failure (5xx / 429 / network)
// without surfacing it. 4xx must NOT retry — it will never succeed.
// These tests stub global.fetch so no real network call is ever made.

function makeProvider() {
  return new OpenAICompatibleProvider({
    baseUrl: 'https://api.test/v1',
    apiKey: 'sk-test',
    completionModel: 'm',
    embeddingBaseUrl: 'https://api.test/v1',
    embeddingApiKey: 'sk-emb',
    embeddingModel: 'emb',
    embeddingDimension: 8
  });
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('OpenAICompatibleProvider fetchWithRetry (Phase G S2)', () => {
  it('retries once on 5xx then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ error: 'boom' }, 503))
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await makeProvider().generateText([{ role: 'user', content: 'hi' }]);
    expect(out).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries once on 429 then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ error: 'rate limited' }, 429))
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await makeProvider().generateText([{ role: 'user', content: 'hi' }]);
    expect(out).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry on 4xx (auth / bad request surfaces immediately)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonRes({ error: 'bad key' }, 401));
    vi.stubGlobal('fetch', fetchMock);
    await expect(makeProvider().generateText([{ role: 'user', content: 'hi' }])).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries on network error then surfaces after exhausting retries', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(makeProvider().generateText([{ role: 'user', content: 'hi' }])).rejects.toThrow('network down');
    // 1 initial attempt + 1 retry.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('embed retries on 5xx then returns the vector', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ error: 'boom' }, 500))
      .mockResolvedValueOnce(jsonRes({ data: [{ embedding: [1, 2, 3, 4, 5, 6, 7, 8] }] }));
    vi.stubGlobal('fetch', fetchMock);
    const vec = await makeProvider().embed('hello');
    expect(vec).toHaveLength(8);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('MockAiProvider topic naming regressions', () => {
  const mock = new MockAiProvider();

  it('uses the effective H1 instead of a generic page title', async () => {
    const output = await mock.generateText([
      { role: 'system', content: '[PROMPT_VERSION:topic-extraction-v1] topic-extraction' },
      {
        role: 'user',
        content: [
          '页面标题：P1',
          '',
          'Facets（章节）：',
          '1. [Facet] 机器学习',
          '',
          'Claims（知识陈述）：',
          '1. [Claim] 机器学习是人工智能的一个分支。'
        ].join('\n')
      }
    ]);
    const parsed = JSON.parse(output) as { topics: Array<{ title: string }> };
    expect(parsed.topics).toHaveLength(1);
    expect(parsed.topics[0].title).toBe('机器学习');
    expect(mockTopicTitle('未命名页面', '1. [Facet] 深度学习')).toBe('深度学习');
  });

  it('keeps synonym H1 wording before server-side normalization', () => {
    expect(mockTopicTitle('P2', '1. [Facet] ML')).toBe('ML');
    expect(mockTopicTitle('P1', '1. [Facet] 机器学习')).toBe('机器学习');
  });

  it('derives stable key-point titles from claims with different wording', async () => {
    expect(mockKeyPointTitle('Alpha is the first concept.', '')).toBe('Alpha');
    expect(mockKeyPointTitle('Beta — the second concept.', '')).toBe('Beta');
    expect(mockKeyPointTitle('机器学习是人工智能的一个分支。', '')).toBe('机器学习');

    const output = await mock.generateText([
      { role: 'system', content: '[PROMPT_VERSION:topic-synthesis-v1] Claim-Evidence 模型' },
      {
        role: 'user',
        content: [
          '[CLID:c1] (section -)',
          '# Alpha Alpha is the first concept. It is important.',
          'Evidence:',
          '  [CID:chunk-1] (page page-1)',
          '  Alpha is the first concept. It is important.',
          '',
          '[CLID:c2] (section -)',
          '# Beta Beta is the second concept. It is also important.',
          'Evidence:',
          '  [CID:chunk-2] (page page-2)',
          '  Beta is the second concept. It is also important.'
        ].join('\n')
      }
    ]);
    const parsed = JSON.parse(output) as { keyPoints: Array<{ title: string }> };
    expect(parsed.keyPoints.map((kp) => kp.title)).toEqual(['Alpha', 'Beta']);
  });
});
