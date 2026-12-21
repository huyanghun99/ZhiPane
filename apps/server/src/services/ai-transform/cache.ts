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

/** Only the last detached consumer cancels the shared upstream computation. */
export class ConsumerCancelledError extends Error {
  constructor() {
    super('消费者已取消');
    this.name = 'ConsumerCancelledError';
  }
}

interface Flight {
  controller: AbortController;
  refs: number;
  promise: Promise<unknown>;
}

export class SingleFlight {
  private readonly flights = new Map<string, Flight>();

  async run<T>(key: string, signal: AbortSignal | undefined, fn: (upstreamSignal: AbortSignal) => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) {
      existing.refs++;
      return this.attach<T>(existing, signal);
    }
    const controller = new AbortController();
    const flight: Flight = {
      controller,
      refs: 1,
      promise: Promise.resolve()
    };
    flight.promise = fn(controller.signal)
      .finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      });
    // A detached flight still needs a rejection handler to avoid an
    // unhandled promise rejection; consumers receive it via attach().
    void flight.promise.catch(() => {});
    this.flights.set(key, flight);
    return this.attach<T>(flight, signal);
  }

  private attach<T>(flight: Flight, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        flight.refs--;
        if (flight.refs <= 0 && !flight.controller.signal.aborted) flight.controller.abort();
        reject(new ConsumerCancelledError());
      };
      flight.promise.then(
        (value) => { if (!done) { done = true; cleanup(); resolve(value as T); } },
        (error) => { if (!done) { done = true; cleanup(); reject(error); } }
      );
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  clear(): void {
    for (const flight of this.flights.values()) flight.controller.abort();
    this.flights.clear();
  }
}

export function cacheKey(parts: unknown[]): string {
  return sha256(JSON.stringify(parts));
}

export const transformCache = new ResultCache();
export const transformSingleFlight = new SingleFlight();
