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

interface StoredEntry {
  /** The value itself, or its JSON text in "json" mode. */
  readonly stored: unknown;
  readonly expiresAt: number | null;
}

/**
 * Entries each write inspects for expiry. Two per write outpaces the one
 * entry a write can add, so expired entries cannot accumulate without bound.
 */
const SWEEP_STEPS_PER_WRITE = 2;

/** Least time between full sweeps at capacity, so they stay rare under load. */
const FULL_SWEEP_INTERVAL_MS = 1000;

/** Longest delay setInterval accepts; anything larger fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class MemoryAdapter extends BaseCacheAdapter {
  readonly name = 'memory';
  /** Insertion order is recency order (oldest first) when maxKeys is set. */
  private readonly entries = new Map<string, StoredEntry>();
  private readonly serialization: 'reference' | 'json';
  private readonly maxKeys?: number;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Where the incremental sweep resumes. A Map iterator stays valid across writes. */
  private sweepCursor = this.entries.entries();
  /**
   * Lower bound on the earliest expiry of any stored entry (Infinity when no
   * entry has a TTL), so a cap full of live entries is never swept.
   */
  private nextExpiryAt = Number.POSITIVE_INFINITY;
  private lastFullSweepAt = Number.NEGATIVE_INFINITY;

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
    if (options.checkPeriodMs !== undefined && options.checkPeriodMs > 0) {
      this.sweepTimer = setInterval(
        () => {
          this.reclaimExpired();
        },
        Math.min(options.checkPeriodMs, MAX_TIMER_MS),
      );
      // The sweep alone must not keep the process alive.
      this.sweepTimer.unref();
    }
  }

  /** Entries held in memory, including expired ones not reclaimed yet. */
  get size(): number {
    return this.entries.size;
  }

  /** Stop the periodic expiry-check timer (no-op when checkPeriodMs is unset). */
  close(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** Stop the periodic expiry-check timer, as close() does. */
  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  override async dispose(): Promise<void> {
    this.close();
  }

  /** The live entry under key; an expired one is dropped and reads as absent. */
  private live(key: string): StoredEntry | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const entry = this.live(key);
    if (entry === undefined) return null;
    if (this.maxKeys !== undefined) {
      // Re-insert at the end: most recently used.
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    const value =
      this.serialization === 'json'
        ? (parseCachedJson(entry.stored as string) as T)
        : (entry.stored as T);
    return { value, expiresAt: entry.expiresAt };
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters, typescript/require-await -- public generic API with an async body over a synchronous backend
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    // undefined is never stored — no backend can round-trip it, so every
    // adapter treats the write as a no-op (get/has/keys all report a miss).
    if (value === undefined) return;
    const effectiveTtl = this.resolveTtl(ttlMs);
    // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
    if (effectiveTtl !== undefined && effectiveTtl <= 0) {
      this.entries.delete(key);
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
    const expiresAt = effectiveTtl === undefined ? null : Date.now() + effectiveTtl;
    if (!this.entries.delete(key)) this.makeRoom();
    this.entries.set(key, { stored, expiresAt });
    if (expiresAt !== null) this.nextExpiryAt = Math.min(this.nextExpiryAt, expiresAt);
    this.sweepSome();
  }

  /** Admit one new key under maxKeys: expired entries go first, then the least recently used. */
  private makeRoom(): void {
    if (this.maxKeys === undefined || this.entries.size < this.maxKeys) return;
    const now = Date.now();
    if (now >= this.nextExpiryAt && now - this.lastFullSweepAt >= FULL_SWEEP_INTERVAL_MS) {
      this.lastFullSweepAt = now;
      this.reclaimExpired();
      if (this.entries.size < this.maxKeys) return;
    }
    for (const oldest of this.entries.keys()) {
      this.entries.delete(oldest);
      return;
    }
  }

  /** Inspect the next few entries, so expired ones are freed without a timer. */
  private sweepSome(): void {
    if (Date.now() < this.nextExpiryAt) return;
    for (let i = 0; i < SWEEP_STEPS_PER_WRITE; i++) {
      const next = this.sweepCursor.next();
      if (next.done === true) {
        this.sweepCursor = this.entries.entries();
        return;
      }
      this.live(next.value[0]);
    }
  }

  /** Drop every expired entry and recompute nextExpiryAt from the survivors. */
  private reclaimExpired(): void {
    let next = Number.POSITIVE_INFINITY;
    for (const key of this.entries.keys()) {
      const expiresAt = this.live(key)?.expiresAt;
      if (typeof expiresAt === 'number' && expiresAt < next) next = expiresAt;
    }
    this.nextExpiryAt = next;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async clear(): Promise<void> {
    this.entries.clear();
    this.nextExpiryAt = Number.POSITIVE_INFINITY;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async has(key: string): Promise<boolean> {
    return this.live(key) !== undefined;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async getTtl(key: string): Promise<TtlResult> {
    const entry = this.live(key);
    if (entry === undefined) return { kind: 'missing' };
    if (entry.expiresAt === null) return { kind: 'permanent' };
    return { kind: 'expiring', ttlMs: Math.max(0, entry.expiresAt - Date.now()) };
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async keys(): Promise<string[]> {
    this.reclaimExpired();
    return [...this.entries.keys()];
  }
}
