import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiErrorCodeFrom, api, ApiError, post, put, streamAiTransform } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('web api helpers smoke', () => {
  it('exports api helper functions', () => {
    expect(typeof api).toBe('function');
    expect(typeof post).toBe('function');
    expect(typeof put).toBe('function');
  });

  it('keeps JSON content-type when custom headers are supplied', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await put('/api/pages/1', { title: 't' }, { headers: { 'X-Zhipane-Page-Session': 's1' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-zhipane-page-session')).toBe('s1');
    expect(init.method).toBe('PUT');
  });

  it('turns a nested ZodError object into a readable string', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { issues: [{ path: ['source', 'text'], message: 'Required' }] }
    }), { status: 400, headers: { 'content-type': 'application/json' } })));
    try {
      await post('/api/test', {});
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect(typeof (err as Error).message).toBe('string');
      expect((err as Error).message).toContain('source.text');
    }
  });

  it('maps HTTP statuses to AI transform error codes', () => {
    expect(aiErrorCodeFrom(429, {})).toBe('RATE_LIMITED');
    expect(aiErrorCodeFrom(413, {})).toBe('INPUT_TOO_LARGE');
    expect(aiErrorCodeFrom(403, { error: 'AI is disabled for this space' })).toBe('AI_DISABLED');
    expect(aiErrorCodeFrom(400, { error: { issues: [] } })).toBe('UPSTREAM_ERROR');
  });

  it('parses CRLF SSE frames and flushes the tail at EOF', async () => {
    const stream = 'data: {"type":"token","text":"a"}\r\n\r\ndata: {"type":"token","text":"b"}';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));
    const events: Array<{ type: string; text?: string }> = [];
    await streamAiTransform({} as never, (e) => events.push(e));
    expect(events.map((e) => e.text)).toEqual(['a', 'b']);
  });
});
