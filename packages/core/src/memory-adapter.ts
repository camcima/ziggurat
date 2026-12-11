import NodeCache from 'node-cache';
import type { CacheEntry, MemoryAdapterOptions, TtlResult } from './types.js';
import { BaseCacheAdapter } from './base-cache-adapter.js';
import { parseCachedJson } from './parse-cached-json.js';

/**
 * JSON.stringify is declared as returning string, but returns undefined for
 * undefined, functions, and symbols. Stating that honestly keeps the callers'
 * skip-the-write checks from looking like dead code.
 */
function stringifyOrUndefined(value: unknown): string | undefined {
  return JSON.stringify(value);
}

/**
 * node-cache keeps entries in a plain object and probes it with
 * `data[key] != null`, which resolves names like "toString" or "__proto__"
 * through Object.prototype, and its getTtl() treats "" as invalid. Prefixing
 * every key makes each stored name a non-empty own property.
 */
const KEY_PREFIX = 'k:';

function storeKey(key: string): string {
  return KEY_PREFIX + key;
}

export class MemoryAdapter extends BaseCacheAdapter {
  readonly name = 'memory';
  private readonly cache: NodeCache;
  private readonly serialization: 'reference' | 'json';
  private readonly maxKeys?: number;
  /**
   * Lower bound on the earliest expiry of any stored entry (Infinity when no
   * entry has a TTL). Admission at capacity sweeps the keyspace only once
   * this has passed, so a cap full of live entries costs O(1) per rejection.
   */
  private nextExpiryAt = Number.POSITIVE_INFINITY;

  constructor(options: MemoryAdapterOptions = {}) {
    super(options);
    if (
      options.maxKeys !== undefined &&
      (!Number.isInteger(options.maxKeys) || options.maxKeys < 1)
    ) {
      throw new Error(`maxKeys must be a positive integer (received ${String(options.maxKeys)}).`);
    }
    if (
      options.checkPeriodMs !== undefined &&
      (!Number.isFinite(options.checkPeriodMs) || options.checkPeriodMs < 0)
    ) {
      throw new Error(
        `checkPeriodMs must be a finite, non-negative number of milliseconds (received ${String(options.checkPeriodMs)}).`,
      );
    }
    this.serialization = options.serialization ?? 'reference';
    this.maxKeys = options.maxKeys;
    this.cache = new NodeCache({
      stdTTL: 0,
      checkperiod: options.checkPeriodMs !== undefined ? options.checkPeriodMs / 1000 : 0,
      useClones: false,
      maxKeys: options.maxKeys ?? -1,
    });
  }

  /** Stop the periodic expiry-check timer (no-op when checkPeriodMs is unset). */
  close(): void {
    this.cache.close();
  }

  /** Stop the periodic expiry-check timer, as close() does. */
  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  override async dispose(): Promise<void> {
    this.close();
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const k = storeKey(key);
    const raw = this.cache.get<unknown>(k);
    if (raw === undefined) return null;

    const value =
      this.serialization === 'json' ? (parseCachedJson(raw as string) as T) : (raw as T);
    const ttl = this.cache.getTtl(k);
    return {
      value,
      expiresAt: ttl === 0 || ttl === undefined ? null : ttl,
    };
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters, typescript/require-await -- public generic API with an async body over a synchronous backend
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    // undefined is never stored — no backend can round-trip it, so every
    // adapter treats the write as a no-op (get/has/keys all report a miss).
    if (value === undefined) return;
    const effectiveTtl = this.resolveTtl(ttlMs);
    // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
    if (effectiveTtl !== undefined && effectiveTtl <= 0) {
      this.cache.del(storeKey(key));
      return;
    }
    let stored: unknown = value;
    if (this.serialization === 'json') {
      // Functions and symbols serialize to undefined — skip those writes so
      // has()/keys() stay consistent with get() reporting a miss.
      const serialized = stringifyOrUndefined(value);
      if (serialized === undefined) return;
      stored = serialized;
    }
    const k = storeKey(key);
    // node-cache rejects ANY set at capacity, even overwrites of existing
    // keys; delete first so existing keys can always be refreshed.
    if (this.maxKeys !== undefined) {
      if (this.cache.has(k)) {
        this.cache.del(k);
      } else if (this.cache.getStats().keys >= this.maxKeys && Date.now() >= this.nextExpiryAt) {
        // node-cache counts expired-but-unread entries against maxKeys and
        // only reclaims one when that exact key is read, so without a sweep
        // a cap filled by short-lived keys would reject every new key until
        // restart. Reclaim them before admitting this one; set() still
        // throws if the cap is genuinely full of live entries. Skipped until
        // some entry can actually have expired (see nextExpiryAt).
        this.reclaimExpired();
      }
    }
    if (effectiveTtl !== undefined) {
      this.cache.set(k, stored, effectiveTtl / 1000);
      this.nextExpiryAt = Math.min(this.nextExpiryAt, Date.now() + effectiveTtl);
    } else {
      this.cache.set(k, stored, 0);
    }
  }

  /**
   * Drop every expired entry (node-cache's has() deletes one it finds
   * expired) and recompute nextExpiryAt from the survivors.
   */
  private reclaimExpired(): void {
    let next = Number.POSITIVE_INFINITY;
    for (const k of this.cache.keys()) {
      if (!this.cache.has(k)) continue;
      const ttl = this.cache.getTtl(k);
      if (ttl !== undefined && ttl !== 0 && ttl < next) next = ttl;
    }
    this.nextExpiryAt = next;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async delete(key: string): Promise<void> {
    this.cache.del(storeKey(key));
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async clear(): Promise<void> {
    this.cache.flushAll();
    this.nextExpiryAt = Number.POSITIVE_INFINITY;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async has(key: string): Promise<boolean> {
    return this.cache.has(storeKey(key));
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async getTtl(key: string): Promise<TtlResult> {
    const k = storeKey(key);
    if (!this.cache.has(k)) return { kind: 'missing' };
    const ttl = this.cache.getTtl(k);
    if (ttl === undefined) return { kind: 'missing' };
    if (ttl === 0) return { kind: 'permanent' };
    return { kind: 'expiring', ttlMs: Math.max(0, ttl - Date.now()) };
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async keys(): Promise<string[]> {
    // node-cache's keys() lists raw storage, including entries whose TTL has
    // passed but which nothing has read since. has() runs node-cache's expiry
    // check, so this agrees with get()/has() and reclaims the expired slots
    // (which otherwise count against maxKeys).
    return this.cache
      .keys()
      .filter((k) => this.cache.has(k))
      .map((k) => k.slice(KEY_PREFIX.length));
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async flushAll(): Promise<void> {
    this.cache.flushAll();
    this.nextExpiryAt = Number.POSITIVE_INFINITY;
  }
}
