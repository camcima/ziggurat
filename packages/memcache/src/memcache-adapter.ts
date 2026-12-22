import type { AdapterTtlOptions, CacheEntry } from '@ziggurat-cache/core';
import { BaseCacheAdapter, decodeCacheEntry, encodeCacheEntry } from '@ziggurat-cache/core';
import type { Client } from 'memjs';

export interface MemcacheAdapterOptions extends AdapterTtlOptions {
  client: Client;
  prefix?: string;
  /**
   * Permit clear()/flushAll(). Memcached cannot delete by prefix, so both
   * erase everything on every server the client uses, including other
   * applications' keys and other adapters' prefixes. They therefore refuse to
   * run, with or without a `prefix`, unless you opt in here.
   */
  allowGlobalFlush?: boolean;
}

// Memcached interprets relative `expires` values above 30 days as an
// absolute unix timestamp, so larger TTLs must be sent as one.
const MEMCACHE_MAX_RELATIVE_EXPIRES_SEC = 60 * 60 * 24 * 30;

// Memcached rejects keys longer than 250 bytes.
const MEMCACHE_MAX_KEY_BYTES = 250;

/** UTF-8 encoded length of `s` (lone surrogates count as U+FFFD, 3 bytes). */
function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export class MemcacheAdapter extends BaseCacheAdapter {
  readonly name = 'memcache';
  private readonly client: Client;
  private readonly prefix: string;
  private readonly allowGlobalFlush: boolean;
  private readonly clientDefaultTtlMs: number | undefined;

  constructor(options: MemcacheAdapterOptions) {
    super(options);
    this.client = options.client;
    this.prefix = options.prefix ?? '';
    this.allowGlobalFlush = options.allowGlobalFlush ?? false;
    // memjs substitutes its client-level `expires` default whenever a call
    // passes a falsy one (`expires || this.options.expires`), so `expires: 0`
    // cannot mean "never expire" on such a client. Entries written without a
    // TTL really do expire after that default; record it in the envelope so
    // getTtl() and backfill agree with what memcached will do.
    const clientExpiresSec = options.client.options?.expires;
    this.clientDefaultTtlMs =
      clientExpiresSec !== undefined && clientExpiresSec > 0 ? clientExpiresSec * 1000 : undefined;
    if (utf8ByteLength(this.prefix) >= MEMCACHE_MAX_KEY_BYTES) {
      throw new Error(
        `MemcacheAdapter prefix must be shorter than ${String(MEMCACHE_MAX_KEY_BYTES)} bytes (memcached's key limit).`,
      );
    }
  }

  /**
   * Memcached refuses keys over 250 bytes. Fail with a clear error before
   * the round trip instead of letting the server reject every get and set
   * for that key — CacheManager would report each one as an ordinary miss.
   */
  private prefixedKey(key: string): string {
    const prefixed = this.prefix + key;
    const bytes = utf8ByteLength(prefixed);
    if (bytes > MEMCACHE_MAX_KEY_BYTES) {
      throw new RangeError(
        `Memcache key is ${String(bytes)} bytes (prefix included); memcached allows at most ${String(MEMCACHE_MAX_KEY_BYTES)}. ` +
          'Hash long or caller-controlled key fragments before caching.',
      );
    }
    return prefixed;
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const result = await this.client.get(this.prefixedKey(key));
    if (result.value === null) return null;

    // Corrupt, malformed, or legacy payload — treat as a miss. Reads never
    // delete: a read-then-delete would race a concurrent writer refreshing
    // the key, and with an empty prefix it would reach keys this adapter does
    // not own. The next set() overwrites the bad payload anyway.
    const entry = decodeCacheEntry<T>(result.value.toString());
    if (entry === null) return null;

    // Memcached enforces the real expiry itself; this envelope check is a
    // clock-skew backstop only, so it reports a miss without deleting — a
    // reader with a fast clock must not evict entries other nodes still see.
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      return null;
    }

    return entry;
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- public generic API: T types the value the caller stores
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    // undefined is never stored — JSON cannot round-trip it, and storing the
    // envelope without a value would read back as a hit carrying undefined.
    if (value === undefined) return;
    const effectiveTtl = this.resolveTtl(ttlMs) ?? this.clientDefaultTtlMs;
    // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
    if (effectiveTtl !== undefined && effectiveTtl <= 0) {
      await this.delete(key);
      return;
    }
    const expiresAt = effectiveTtl !== undefined ? Date.now() + effectiveTtl : null;
    const serialized = encodeCacheEntry(value, expiresAt);
    // JSON cannot represent the value: a no-op, like undefined.
    if (serialized === undefined) return;
    const prefixed = this.prefixedKey(key);

    // Memcached TTL is in seconds; 0 means no expiration (unless the client
    // has a default `expires` — see the constructor).
    let expiresSec = 0;
    if (effectiveTtl !== undefined) {
      expiresSec = Math.ceil(effectiveTtl / 1000);
      if (expiresSec > MEMCACHE_MAX_RELATIVE_EXPIRES_SEC) {
        // Send as an absolute unix timestamp (seconds) for >30-day TTLs.
        expiresSec = Math.ceil((Date.now() + effectiveTtl) / 1000);
      }
    }
    await this.client.set(prefixed, serialized, { expires: expiresSec });
  }

  async delete(key: string): Promise<void> {
    await this.client.delete(this.prefixedKey(key));
  }

  async clear(): Promise<void> {
    if (!this.allowGlobalFlush) {
      throw new Error(
        "MemcacheAdapter.clear()/flushAll() would erase every key on the memcached server, including keys outside this adapter's prefix. " +
          'Pass `allowGlobalFlush: true` if that is intended.',
      );
    }
    await this.client.flush();
  }
}
