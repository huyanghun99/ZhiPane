import { describe, expect, it } from 'vitest';
import {
  MockAiProvider, selectProviderMode, type ResolvedAiRuntime
} from '../services/ai.service';

const base: ResolvedAiRuntime = {
  policy: 'cloud_allowed',
  embeddingDimension: 1536,
  driver: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'chat-key',
  completionModel: 'gpt-4o-mini',
  embeddingBaseUrl: '',
  embeddingApiKey: '',
  embeddingModel: 'mock-embedding'
};

describe('mock AI provider', () => {
  it('generates deterministic embedding dimensions', async () => {
    const ai = new MockAiProvider();
    const vector = await ai.embed('hello');
    expect(vector.length).toBe(1536);
  });
});

describe('AI provider selection', () => {
  it('uses the real chat model when only the dialogue API is configured', () => {
    expect(selectProviderMode(base)).toBe('chat-only');
  });

  it('uses a remote provider only when both endpoints are ready', () => {
    expect(selectProviderMode({
      ...base,
      embeddingApiKey: 'embedding-key', embeddingModel: 'text-embedding-3-small'
    })).toBe('remote');
  });

  it('keeps chat local for an embedding-only setup', () => {
    expect(selectProviderMode({
      ...base,
      apiKey: '',
      embeddingApiKey: 'embedding-key', embeddingModel: 'text-embedding-3-small'
    })).toBe('embedding-only');
  });

  it('stays local for mock driver, missing key or mock embedding model', () => {
    expect(selectProviderMode({ ...base, driver: 'mock' })).toBe('local');
    expect(selectProviderMode({ ...base, apiKey: '' })).toBe('local');
    expect(selectProviderMode({
      ...base, embeddingApiKey: 'embedding-key', embeddingModel: 'mock-embedding'
    })).toBe('chat-only');
  });
});
