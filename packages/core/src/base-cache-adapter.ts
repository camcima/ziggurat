import type {
  AdapterTtlOptions,
  AdapterTtlPolicy,
  CacheAdapter,
  CacheEntry,
  CacheSetEntry,
  TtlResult,
} from './types.js';

/**
 * Run fn over items with at most `limit` calls in flight, settling every one
 * (like Promise.allSettled, results in input order).
 */
async function settleWithConcurrency<I, R>(
  items: readonly I[],
  limit: number,
  fn: (item: I) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = Array.from<PromiseSettledResult<R>>({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Reject with the first failure, after every operation has settled. */
function throwFirstRejection(results: PromiseSettledResult<unknown>[]): void {
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

export abstract class BaseCacheAdapter implements CacheAdapter {
  abstract readonly name: string;
  /** This layer's own TTL policy; read by CacheManager when backfilling. */
  readonly ttlPolicy: AdapterTtlPolicy;
  /**
   * Most per-key operations the default mget/mset/mdel run at once, so a
   * large batch does not queue thousands of requests on one client.
   * Subclasses may change it; adapters with native batch commands override
   * those methods instead.
   */
  protected batchConcurrency = 32;

  constructor(ttlOptions: AdapterTtlOptions = {}) {
    BaseCacheAdapter.assertValidTtlOption('defaultTtlMs', ttlOptions.defaultTtlMs);
    BaseCacheAdapter.assertValidTtlOption('maxTtlMs', ttlOptions.maxTtlMs);
    this.ttlPolicy = Object.freeze({
      defaultTtlMs: ttlOptions.defaultTtlMs,
      maxTtlMs: ttlOptions.maxTtlMs,
    });
  }

  private static assertValidTtlOption(name: string, value: number | undefined): void {
    // Zero is rejected too: adapters drop writes whose effective TTL is
    // <= 0, so a zero cap or default would silently store nothing.
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      throw new Error(
        `${name} must be a finite, positive number of milliseconds (received ${String(value)}).`,
      );
    }
  }

  /**
   * Resolve the effective TTL: explicit ttlMs wins over defaultTtlMs;
   * maxTtlMs caps the result (and bounds permanent entries).
   * Returns undefined (no expiry) only when none of ttlMs, defaultTtlMs,
   * or maxTtlMs is set.
   * Throws when ttlMs is non-finite (NaN or ±Infinity).
   */
  protected resolveTtl(ttlMs?: number): number | undefined {
    if (ttlMs !== undefined && !Number.isFinite(ttlMs)) {
      throw new Error(`ttlMs must be a finite number of milliseconds (received ${String(ttlMs)}).`);
    }
    const { defaultTtlMs, maxTtlMs } = this.ttlPolicy;
    const requested = ttlMs ?? defaultTtlMs;
    if (maxTtlMs === undefined) return requested;
    if (requested === undefined) return maxTtlMs;
    return Math.min(requested, maxTtlMs);
  }

  abstract get<T>(key: string): Promise<CacheEntry<T> | null>;
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- public generic API: T types the value the caller stores
  abstract set<T>(key: string, value: T, ttlMs?: number): Promise<void>;
  abstract delete(key: string): Promise<void>;
  abstract clear(): Promise<void>;

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async getTtl(key: string): Promise<TtlResult> {
    const entry = await this.get(key);
    if (entry === null) return { kind: 'missing' };
    if (entry.expiresAt === null) return { kind: 'permanent' };
    return {
      kind: 'expiring',
      ttlMs: Math.max(0, entry.expiresAt - Date.now()),
    };
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async keys(): Promise<string[]> {
    throw new Error(`${this.name} does not support key enumeration. Override keys() to enable.`);
  }

  /**
   * Reads each key individually. Per-key failures are skipped rather than
   * rejecting the whole batch, so callers get a partial result Map — the
   * behavior every adapter is held to by the contract suite. If EVERY key
   * fails, the batch rejects with an AggregateError instead: an outage must
   * not read as a batch of misses. Writes keep the opposite policy: a failed
   * mset/mdel rejects so the layer is reported as having failed the write.
   */
  async mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>> {
    const result = new Map<string, CacheEntry<T>>();
    const settled = await settleWithConcurrency(keys, this.batchConcurrency, async (key) => {
      const entry = await this.get<T>(key);
      if (entry !== null) result.set(key, entry);
    });
    const failures = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failures.length > 0 && failures.length === keys.length) {
      throw new AggregateError(
        failures.map((f) => f.reason as unknown),
        `All ${String(keys.length)} key read(s) failed during mget`,
      );
    }
    return result;
  }

  async mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void> {
    throwFirstRejection(
      await settleWithConcurrency(entries, this.batchConcurrency, (e) =>
        this.set(e.key, e.value, e.ttlMs),
      ),
    );
  }

  async mdel(keys: readonly string[]): Promise<void> {
    throwFirstRejection(
      await settleWithConcurrency(keys, this.batchConcurrency, (k) => this.delete(k)),
    );
  }

  async flushAll(): Promise<void> {
    await this.clear();
  }

  /** No-op by default; override to release resources the adapter started. */
  async dispose(): Promise<void> {
    // Nothing to release.
  }
}
