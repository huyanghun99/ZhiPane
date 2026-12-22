import type { QueryClient } from '@tanstack/react-query';
import type { SearchResult } from './useSearch';

export type SearchMode = 'keyword' | 'hybrid' | 'vector';
export type SearchScope = 'space' | 'workspace';

export type SearchCacheEntry = { results: SearchResult[]; ts: number };

/** Identity and scope are part of the key — never a bare `mode:query` string. */
export function searchQueryKey(input: {
  userId: string;
  workspaceId: string;
  scopeKey: string;
  mode: SearchMode;
  query: string;
}) {
  return ['search', input.userId, input.workspaceId, input.scopeKey, input.mode, input.query] as const;
}

export function searchScopeKey(scope: SearchScope, spaceId?: string): string {
  return scope === 'space' ? `space:${spaceId ?? 'none'}` : 'workspace';
}

export function readSearchCache(
  qc: QueryClient, key: readonly unknown[], ttlMs: number
): SearchResult[] | null {
  const hit = qc.getQueryData<SearchCacheEntry>(key);
  if (!hit) return null;
  if (Date.now() - hit.ts >= ttlMs) {
    qc.removeQueries({ queryKey: key, exact: true });
    return null;
  }
  return hit.results;
}

export function writeSearchCache(qc: QueryClient, key: readonly unknown[], results: SearchResult[]): void {
  qc.setQueryData(key, { results, ts: Date.now() } satisfies SearchCacheEntry);
}

/** In-flight requests are identity-scoped so logout can abort the old user. */
const inFlight = new Map<string, AbortController>();

export function registerSearchRequest(identity: string, ctrl: AbortController): void {
  cancelSearchRequest(identity);
  inFlight.set(identity, ctrl);
}

export function unregisterSearchRequest(identity: string, ctrl: AbortController): void {
  if (inFlight.get(identity) === ctrl) inFlight.delete(identity);
}

export function cancelSearchRequest(identity: string): void {
  const ctrl = inFlight.get(identity);
  if (ctrl) {
    inFlight.delete(identity);
    ctrl.abort();
  }
}

/** Called before clearing the QueryClient on logout/identity switch. */
export function cancelAllSearchRequests(userId?: string): void {
  for (const [identity, ctrl] of [...inFlight]) {
    if (!userId || identity.startsWith(`${userId}|`)) {
      inFlight.delete(identity);
      ctrl.abort();
    }
  }
}

export function clearSearchCache(qc: QueryClient, userId?: string): void {
  qc.removeQueries({ queryKey: userId ? ['search', userId] : ['search'] });
}
