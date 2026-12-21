import { env } from '../../env';
import { sha256 } from '../../utils/crypto';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  bytes: number;
}

/** Process-local LRU + TTL for successful model results. Restart = cache miss. */
export class ResultCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private bytes = 0;
  hits = 0;

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return entry.value as T;
  }

  set<T>(key: string, value: T): void {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8') || 1;
    if (bytes > env.AI_TRANSFORM_CACHE_MAX_BYTES) return;
    this.delete(key);
    this.store.set(key, { value, expiresAt: Date.now() + env.AI_TRANSFORM_CACHE_TTL_MS, bytes });
    this.bytes += bytes;
    this.prune();
  }

  private delete(key: string): void {
    const entry = this.store.get(key);
    if (!entry) return;
    this.store.delete(key);
    this.bytes -= entry.bytes;
  }

  private prune(): void {
    while (this.store.size > env.AI_TRANSFORM_CACHE_MAX_ENTRIES || this.bytes > env.AI_TRANSFORM_CACHE_MAX_BYTES) {
      const oldest = this.store.keys().next().value as string | undefined;
      if (!oldest) break;
      this.delete(oldest);
    }
  }

  clear(): void {
    this.store.clear();
    this.bytes = 0;
    this.hits = 0;
  }
}

export function cacheKey(parts: unknown[]): string {
  return sha256(JSON.stringify(parts));
}

export const transformCache = new ResultCache();
