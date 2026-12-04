import type {
  AdapterTtlOptions,
  CacheEntry,
  CacheSetEntry,
} from "@ziggurat-cache/core";
import { BaseCacheAdapter, decodeCacheEntry } from "@ziggurat-cache/core";
import type { Redis } from "ioredis";

export interface RedisAdapterOptions extends AdapterTtlOptions {
  client: Redis;
  prefix?: string;
  /**
   * Permit clear()/flushAll() when no `prefix` is configured. Without a
   * prefix those methods match every key in the database — including keys
   * written by other applications — so they refuse to run unless you opt in
   * here. Reads, writes, and deletes of individual keys are unaffected.
   */
  allowUnprefixedClear?: boolean;
}

// Keys per UNLINK command in bulk deletes. Bounds both the argument list
// built in this process and the time any single command holds Redis's main
// thread.
const DELETE_BATCH_SIZE = 500;

export class RedisAdapter extends BaseCacheAdapter {
  readonly name = "redis";
  private readonly client: Redis;
  private readonly prefix: string;
  private readonly allowUnprefixedClear: boolean;
  /**
   * The ioredis client's own `keyPrefix` option. ioredis prepends it to
   * key-position arguments only, so it is applied to GET/SET/DEL but not to
   * a SCAN MATCH pattern, and SCAN replies carry it. clear() and keys()
   * account for it explicitly.
   */
  private readonly clientKeyPrefix: string;

  constructor(options: RedisAdapterOptions) {
    super(options);
    this.client = options.client;
    this.prefix = options.prefix ?? "";
    this.allowUnprefixedClear = options.allowUnprefixedClear ?? false;
    const clientOptions = (
      options.client as { options?: { keyPrefix?: unknown } }
    ).options;
    this.clientKeyPrefix =
      typeof clientOptions?.keyPrefix === "string"
        ? clientOptions.keyPrefix
        : "";
  }

  private prefixedKey(key: string): string {
    return this.prefix + key;
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const raw = await this.client.get(this.prefixedKey(key));
    if (raw === null) return null;

    // Corrupt, malformed, or legacy payload — treat as a miss. Reads never
    // delete: a read-then-delete would race a concurrent writer refreshing
    // the key, and with an empty prefix it would reach keys this adapter does
    // not own. The next set() overwrites the bad payload anyway.
    const entry = decodeCacheEntry<T>(raw);
    if (entry === null) return null;

    // Redis enforces the real expiry via PSETEX; this envelope check is a
    // clock-skew backstop only, so it reports a miss without deleting — a
    // reader with a fast clock must not evict entries other nodes still see.
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      return null;
    }

    return entry;
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    // undefined is never stored — JSON cannot round-trip it, and storing the
    // envelope without a value would read back as a hit carrying undefined.
    if (value === undefined) return;
    const effectiveTtl = this.resolveTtl(ttlMs);
    // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
    if (effectiveTtl !== undefined && effectiveTtl <= 0) {
      await this.delete(key);
      return;
    }
    const ttlInt =
      effectiveTtl !== undefined ? Math.ceil(effectiveTtl) : undefined;
    const expiresAt = ttlInt !== undefined ? Date.now() + ttlInt : null;
    const serialized = JSON.stringify({ value, expiresAt });
    const prefixed = this.prefixedKey(key);

    if (ttlInt !== undefined) {
      await this.client.psetex(prefixed, ttlInt, serialized);
    } else {
      await this.client.set(prefixed, serialized);
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.prefixedKey(key));
  }

  private static escapeGlob(literal: string): string {
    return literal.replace(/[\\*?[\]]/g, "\\$&");
  }

  /**
   * clear()/flushAll() delete every key matching `prefix + "*"` (behind the
   * client's `keyPrefix`, if it has one). With neither prefix that is the
   * entire database, so refuse unless the caller explicitly opted in via
   * `allowUnprefixedClear`.
   */
  private assertClearIsScoped(): void {
    if (
      this.clientKeyPrefix + this.prefix === "" &&
      !this.allowUnprefixedClear
    ) {
      throw new Error(
        "RedisAdapter.clear()/flushAll() would delete every key in the database because no prefix is configured. " +
          "Set a `prefix`, or pass `allowUnprefixedClear: true` if wiping the whole database is intended.",
      );
    }
  }

  /**
   * Yields this adapter's keys one SCAN page at a time, as the names the
   * client addresses them by (that is, with the client's `keyPrefix`
   * stripped, since ioredis re-applies it to every key argument). Paging
   * keeps memory bounded however large the keyspace is.
   */
  private async *scanKeyBatches(): AsyncGenerator<string[]> {
    const pattern =
      RedisAdapter.escapeGlob(this.clientKeyPrefix + this.prefix) + "*";
    let cursor = "0";
    do {
      const [nextCursor, batch] = await this.client.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        100,
      );
      cursor = nextCursor;
      if (batch.length > 0) {
        yield batch.map((k) => k.slice(this.clientKeyPrefix.length));
      }
    } while (cursor !== "0");
  }

  /** Delete keys (as the client addresses them) in bounded UNLINK batches. */
  private async unlinkInBatches(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const pipeline = this.client.pipeline();
    for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
      pipeline.unlink(...keys.slice(i, i + DELETE_BATCH_SIZE));
    }
    const results = await pipeline.exec();
    this.checkPipelineErrors(results);
  }

  private checkPipelineErrors(
    results: Array<[Error | null, unknown]> | null,
  ): void {
    if (!results) return;
    const errors = results
      .filter(([err]) => err !== null)
      .map(([err]) => err as Error);
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `${String(errors.length)} Redis pipeline command(s) failed`,
      );
    }
  }

  async clear(): Promise<void> {
    this.assertClearIsScoped();
    // Delete each page as it arrives rather than collecting the whole
    // keyspace first. Deleting keys SCAN has already returned is safe.
    for await (const batch of this.scanKeyBatches()) {
      await this.unlinkInBatches(batch);
    }
  }

  async keys(): Promise<string[]> {
    const keys: string[] = [];
    for await (const batch of this.scanKeyBatches()) {
      for (const k of batch) keys.push(k.slice(this.prefix.length));
    }
    return keys;
  }

  async mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>> {
    if (keys.length === 0) return new Map();

    const prefixedKeys = keys.map((k) => this.prefixedKey(k));
    const pipeline = this.client.pipeline();
    for (const pk of prefixedKeys) {
      pipeline.get(pk);
    }
    const results = await pipeline.exec();
    const map = new Map<string, CacheEntry<T>>();

    if (!results) return map;

    // Per-key errors are skipped for a partial result, but if every read
    // failed the outage must surface rather than read as a batch of misses.
    if (results.every(([err]) => err !== null)) {
      this.checkPipelineErrors(results);
    }

    for (let i = 0; i < keys.length; i++) {
      const [err, raw] = results[i] as [Error | null, string | null];
      if (err || raw === null) continue;

      // Corrupt, malformed, or legacy payload — a miss, deleted by nobody.
      // See get().
      const entry = decodeCacheEntry<T>(raw);
      if (entry === null) continue;
      if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
        continue;
      }
      map.set(keys[i], entry);
    }

    return map;
  }

  async mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void> {
    if (entries.length === 0) return;

    const pipeline = this.client.pipeline();
    let queued = 0;
    for (const entry of entries) {
      // undefined is never stored — see set().
      if (entry.value === undefined) continue;
      const effectiveTtl = this.resolveTtl(entry.ttlMs);
      const prefixed = this.prefixedKey(entry.key);
      // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
      if (effectiveTtl !== undefined && effectiveTtl <= 0) {
        pipeline.del(prefixed);
        queued++;
        continue;
      }
      const ttlInt =
        effectiveTtl !== undefined ? Math.ceil(effectiveTtl) : undefined;
      const expiresAt = ttlInt !== undefined ? Date.now() + ttlInt : null;
      const serialized = JSON.stringify({ value: entry.value, expiresAt });

      if (ttlInt !== undefined) {
        pipeline.psetex(prefixed, ttlInt, serialized);
      } else {
        pipeline.set(prefixed, serialized);
      }
      queued++;
    }
    if (queued === 0) return;
    const results = await pipeline.exec();
    this.checkPipelineErrors(results);
  }

  async mdel(keys: readonly string[]): Promise<void> {
    await this.unlinkInBatches(keys.map((k) => this.prefixedKey(k)));
  }
}
