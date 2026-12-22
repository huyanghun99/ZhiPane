import { describe, expect, it } from 'vitest';
import {
  cancelAllSearchRequests, registerSearchRequest, searchQueryKey, searchScopeKey
} from './searchCache';

describe('scoped search cache key', () => {
  it('includes identity, workspace, effective scope, mode and query', () => {
    const base = { userId: 'u1', workspaceId: 'w1', scopeKey: 'space:s1', mode: 'hybrid' as const, query: 'q' };
    expect(searchQueryKey(base)).toEqual(['search', 'u1', 'w1', 'space:s1', 'hybrid', 'q']);
    expect(searchQueryKey(base)).not.toEqual(searchQueryKey({ ...base, userId: 'u2' }));
    expect(searchQueryKey(base)).not.toEqual(searchQueryKey({ ...base, workspaceId: 'w2' }));
    expect(searchQueryKey(base)).not.toEqual(searchQueryKey({ ...base, scopeKey: searchScopeKey('workspace') }));
    expect(searchQueryKey(base)).not.toEqual(searchQueryKey({ ...base, mode: 'vector' }));
    expect(searchQueryKey(base)).not.toEqual(searchQueryKey({ ...base, query: 'other' }));
  });

  it('aborts only requests belonging to the cancelled identity', () => {
    const old = new AbortController();
    const current = new AbortController();
    registerSearchRequest('u1|w1|space:s1', old);
    registerSearchRequest('u2|w1|space:s1', current);
    cancelAllSearchRequests('u1');
    expect(old.signal.aborted).toBe(true);
    expect(current.signal.aborted).toBe(false);
  });
});
