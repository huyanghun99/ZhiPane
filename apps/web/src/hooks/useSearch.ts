import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import {
  cancelAllSearchRequests, clearSearchCache, readSearchCache, registerSearchRequest,
  searchQueryKey, searchScopeKey, unregisterSearchRequest, writeSearchCache,
  type SearchMode, type SearchScope
} from './searchCache';

export type SearchResult = {
  id: string; pageId?: string; spaceId?: string; title: string; content: string;
  excerpt?: string; snippet?: string; score?: number; source?: string;
};

const CACHE_TTL_MS = 60_000;

/**
 * Search state lives in the existing QueryClient, keyed by identity, workspace,
 * effective space scope, mode and query. Aborted responses never touch the
 * cache; scope/identity changes drop both visible results and cached entries.
 */
export function useSearch(params: { userId: string; workspaceId: string; spaceId?: string }) {
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [scope, setScope] = useState<SearchScope>('space');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scopeKey = searchScopeKey(scope, params.spaceId);
  const identity = `${params.userId}|${params.workspaceId}|${scopeKey}`;

  const run = useCallback(async () => {
    const q = query.trim();
    if (!q) { setResults([]); setLoading(false); return; }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    registerSearchRequest(identity, ctrl);
    const key = searchQueryKey({
      userId: params.userId, workspaceId: params.workspaceId,
      scopeKey, mode, query: q
    });
    const hit = readSearchCache(qc, key, CACHE_TTL_MS);
    if (hit) {
      unregisterSearchRequest(identity, ctrl);
      setResults(hit); setLoading(false); setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await api<{ results: SearchResult[] }>('/api/search', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId: params.workspaceId,
          ...(scope === 'space' ? { spaceId: params.spaceId } : {}),
          query: q,
          limit: 20,
          mode
        }),
        signal: ctrl.signal
      });
      // A response that lands after logout/scope change is never cached shown.
      if (ctrl.signal.aborted || abortRef.current !== ctrl) return;
      writeSearchCache(qc, key, res.results);
      setResults(res.results);
    } catch (err) {
      if ((err as Error).name !== 'AbortError' && !ctrl.signal.aborted && abortRef.current === ctrl) {
        setError(err as Error);
      }
    } finally {
      unregisterSearchRequest(identity, ctrl);
      if (!ctrl.signal.aborted && abortRef.current === ctrl) setLoading(false);
    }
  }, [query, mode, scope, scopeKey, identity, params.userId, params.workspaceId, params.spaceId, qc]);

  // Debounced auto-search; keyword is faster than semantic/vector.
  useEffect(() => {
    if (!query.trim()) { setResults([]); return; }
    const delay = mode === 'keyword' ? 300 : 600;
    const t = setTimeout(() => void run(), delay);
    return () => clearTimeout(t);
  }, [query, mode, scope, run]);

  // A new keystroke cancels the previous request immediately, before its
  // response can land in the scoped cache.
  useEffect(() => () => { abortRef.current?.abort(); }, [query]);

  // Scope/identity changes must visibly clear results immediately, including
  // any in-flight request from the previous scope or user.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    cancelAllSearchRequests(params.userId);
    clearSearchCache(qc, params.userId);
    setResults([]); setLoading(false); setError(null);
    return () => { abortRef.current?.abort(); };
  }, [params.userId, params.workspaceId, scopeKey, mode, qc]);

  return { query, setQuery, mode, setMode, scope, setScope, results, loading, error, run };
}
