export interface CacheEntry<T> {
  value: T;
  expiresAt: number | null;
}

export interface CacheSetEntry<T> {
  key: string;
  value: T;
  ttlMs?: number;
}

export type TtlResult =
  | { kind: 'missing' }
  | { kind: 'permanent' }
  | { kind: 'expiring'; ttlMs: number };

export interface AdapterTtlOptions {
  /**
   * Fallback TTL in milliseconds, applied when set()/mset() is called
   * without an explicit ttlMs. An explicit ttlMs always wins.
   */
  defaultTtlMs?: number;
  /**
   * Upper bound in milliseconds applied to every entry — explicit TTLs,
   * defaultTtlMs, and otherwise-permanent entries are all capped to this.
   */
  maxTtlMs?: number;
}

/**
 * An adapter's own TTL policy, exposed so CacheManager can keep backfilled
 * entries inside the target layer's policy instead of copying the source
 * layer's remaining lifetime verbatim. Adapters extending BaseCacheAdapter
 * get this for free; adapters that omit it receive the source entry's
 * remaining TTL on backfill.
 */
export type AdapterTtlPolicy = Readonly<AdapterTtlOptions>;

export interface CacheAdapter {
  readonly name: string;
  readonly ttlPolicy?: AdapterTtlPolicy;
  get<T>(key: string): Promise<CacheEntry<T> | null>;
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- public generic API: T types the value the caller stores
  set<T>(key: string, value: T, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  has(key: string): Promise<boolean>;
  getTtl(key: string): Promise<TtlResult>;
  keys(): Promise<string[]>;
  mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>>;
  mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void>;
  mdel(keys: readonly string[]): Promise<void>;
  flushAll(): Promise<void>;
  /**
   * Release what the adapter itself started (timers, owned connections).
   * Optional, so adapters implementing this interface directly stay valid.
   * A client handed to the adapter by the caller is the caller's to close.
   */
  dispose?(): Promise<void>;
}

export interface StampedeConfig {
  coalesce?: boolean;
  /**
   * Stop joining an operation once it has been running this long: the next
   * wrap() for the key starts its own instead of waiting on a factory that may
   * never settle. The old operation keeps running, and still caches its value
   * if it finishes (unless a mutation fenced it). Set it above your slowest
   * factory; a lower value lets several run at once. Default: no limit.
   */
  maxJoinAgeMs?: number;
}

// ── Cache Events ──

export interface CacheHitEvent {
  key: string;
  namespace?: string;
  layerName: string;
  layerIndex: number;
  durationMs: number;
}

export interface CacheMissEvent {
  key: string;
  namespace?: string;
  durationMs: number;
}

export interface CacheSetEvent {
  key: string;
  namespace?: string;
  ttlMs?: number;
  durationMs: number;
}

export interface CacheDeleteEvent {
  key: string;
  namespace?: string;
  durationMs: number;
}

export interface CacheErrorEvent {
  /** The key; for a batch operation, its keys joined with "," (the first 10 of a larger batch). */
  key: string;
  /** Every key of a failed batch operation (mget, mset, mdel, and backfills from mget). */
  keys?: readonly string[];
  namespace?: string;
  operation: 'get' | 'set' | 'delete' | 'has' | 'getTtl' | 'mget' | 'mset' | 'mdel' | 'backfill';
  layerName: string;
  layerIndex: number;
  error: unknown;
}

/** Emitted once a backfill has been written to at least one layer. */
export interface CacheBackfillEvent {
  key: string;
  namespace?: string;
  sourceLayerName: string;
  sourceLayerIndex: number;
  /** The layers that accepted the copy. */
  targetLayerNames: string[];
}

export interface CacheWrapHitEvent {
  key: string;
  namespace?: string;
  durationMs: number;
}

export interface CacheWrapMissEvent {
  key: string;
  namespace?: string;
  /**
   * The whole wrap() as its caller saw it: lookup, factory, and — with
   * wrapWrites "await" — the cache writes. Background writes are excluded.
   */
  durationMs: number;
  /** The factory call alone. */
  factoryDurationMs: number;
}

export interface CacheWrapCoalesceEvent {
  key: string;
  namespace?: string;
}

export interface CacheMgetEvent {
  keys: string[];
  namespace?: string;
  hitCount: number;
  missCount: number;
  durationMs: number;
}

export interface CacheMsetEvent {
  keyCount: number;
  namespace?: string;
  durationMs: number;
}

export interface CacheMdelEvent {
  keyCount: number;
  namespace?: string;
  durationMs: number;
}

export type CacheEventMap = {
  hit: CacheHitEvent;
  miss: CacheMissEvent;
  set: CacheSetEvent;
  delete: CacheDeleteEvent;
  error: CacheErrorEvent;
  backfill: CacheBackfillEvent;
  'wrap:hit': CacheWrapHitEvent;
  'wrap:miss': CacheWrapMissEvent;
  'wrap:coalesce': CacheWrapCoalesceEvent;
  mget: CacheMgetEvent;
  mset: CacheMsetEvent;
  mdel: CacheMdelEvent;
};

// ── Options ──

import type { TypedEventEmitter } from './event-emitter.js';

export interface CacheCloseOptions {
  /**
   * How long close() waits for background writes and backfills before
   * disposing the layers anyway. Default 5000; 0 does not wait.
   */
  drainTimeoutMs?: number;
}

export interface CacheManagerOptions {
  layers: CacheAdapter[];
  namespace?: string;
  syncBackfill?: boolean;
  stampede?: StampedeConfig;
  events?: TypedEventEmitter<CacheEventMap>;
  /**
   * Controls whether wrap() waits for the computed value to be written to
   * every layer before resolving.
   *
   * "await" (default): resolve only after all layer writes settle, so a
   * read issued after wrap() resolves sees the value — provided the writes
   * succeeded, the entry has not expired, and no concurrent set/delete has
   * replaced it. A slow layer adds its full write latency to every wrap()
   * miss — and to every caller coalesced onto it.
   *
   * "background": resolve as soon as the factory does and let the writes
   * settle in the background. Lower miss latency at the cost of a brief
   * window where the value is not yet cached. Write failures still surface
   * via "error" events.
   */
  wrapWrites?: 'await' | 'background';
  /**
   * When true, set/mset/delete/mdel throw an AggregateError if EVERY
   * layer fails the write. Default false (failed writes never throw; they
   * are observable only via "error" events).
   *
   * "all" throws if ANY layer fails. Use it when invalidation matters: after a
   * delete that failed on a lower layer, the old value is read from there and
   * copied back into the layers above. The other layers have still applied the
   * mutation, so retrying it is safe.
   *
   * In a single-layer configuration, any write failure will throw because
   * "every layer" is the one layer.
   *
   * With true, a write that succeeds on some layers does not throw, and does not make
   * the next read return the new value: if an earlier layer failed the
   * write, its older entry still answers reads until it expires or is
   * overwritten.
   *
   * `wrap()` is unaffected by this option — it always returns the computed
   * factory value and surfaces cache-write failures only via "error" events.
   */
  strictWrites?: boolean | 'all';
}

export interface MemoryAdapterOptions extends AdapterTtlOptions {
  /**
   * Interval in ms for proactive eviction of expired entries.
   * Default 0 (disabled): expired entries are removed when accessed and, a
   * few at a time, as new entries are written. Set this to also free them
   * while the cache is idle.
   * Very small values create a tight eviction loop; prefer >= 1000 (1 second).
   */
  checkPeriodMs?: number;
  /**
   * Maximum number of keys (a positive integer). Default unlimited, so set
   * this whenever keys derive from user input. A new key at capacity evicts
   * the least recently used one (a get or a write counts as use); expired
   * entries are reclaimed first, on a best-effort basis.
   */
  maxKeys?: number;
  /**
   * "reference" (default): store live references — fastest, but returned
   * objects can be mutated by callers (poisoning the cache) and rich types
   * (Date, Map) survive here while JSON-based layers flatten them, so
   * multi-layer reads can return different shapes per layer.
   * "json": JSON round-trip on every set/get — consistent with the Redis,
   * SQLite, and Memcache adapters and immune to caller mutation. Circular
   * references throw at `set()` time, and values JSON cannot represent at all
   * (functions, symbols) are skipped like `undefined`: nothing is stored, and
   * reads, `has()`, and `keys()` all report a miss.
   */
  serialization?: 'reference' | 'json';
}
