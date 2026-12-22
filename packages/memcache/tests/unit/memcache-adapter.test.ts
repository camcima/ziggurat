import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemcacheAdapter } from '../../src/memcache-adapter.js';
import type { Client } from 'memjs';

function createMockClient(): Client {
  const store = new Map<string, { value: Buffer; expiresAt: number | null }>();

  return {
    get: vi.fn(async (key: string) => {
      const entry = store.get(key);
      if (!entry) return { value: null, flags: null };
      if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
        store.delete(key);
        return { value: null, flags: null };
      }
      return { value: entry.value, flags: null };
    }),
    set: vi.fn(async (key: string, value: string, options?: { expires?: number }) => {
      const expiresSec = options?.expires ?? 0;
      const expiresAt = expiresSec > 0 ? Date.now() + expiresSec * 1000 : null;
      store.set(key, { value: Buffer.from(value), expiresAt });
      return true;
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
      return true;
    }),
    flush: vi.fn(async () => {
      store.clear();
      return true;
    }),
  } as unknown as Client;
}

describe('MemcacheAdapter', () => {
  let mockClient: Client;
  let adapter: MemcacheAdapter;

  beforeEach(() => {
    mockClient = createMockClient();
    adapter = new MemcacheAdapter({ client: mockClient });
  });

  describe('name', () => {
    it('should return "memcache"', () => {
      expect(adapter.name).toBe('memcache');
    });
  });

  describe('malformed envelopes', () => {
    it.each([
      ['JSON null', 'null'],
      ['an empty object', '{}'],
      ['a missing value', '{"expiresAt":null}'],
      ['a string expiresAt', '{"value":1,"expiresAt":"soon"}'],
    ])('get treats %s as a miss', async (_label, raw) => {
      await mockClient.set('k', raw, {});
      await expect(adapter.get('k')).resolves.toBeNull();
    });

    it('mget skips a JSON null payload without losing the rest of the batch', async () => {
      await adapter.set('good', 'v1');
      await mockClient.set('bad', 'null', {});
      const result = await adapter.mget<string>(['good', 'bad']);
      expect(result.get('good')?.value).toBe('v1');
      expect(result.has('bad')).toBe(false);
    });
  });

  describe('get', () => {
    it('should return null on cache miss', async () => {
      const result = await adapter.get('nonexistent');
      expect(result).toBeNull();
    });

    it('should return CacheEntry on cache hit', async () => {
      await adapter.set('key1', 'hello');
      const result = await adapter.get<string>('key1');
      expect(result).not.toBeNull();
      expect(result!.value).toBe('hello');
    });

    it('should deserialize JSON-stored values', async () => {
      await adapter.set('key1', { foo: 'bar' });
      const result = await adapter.get<{ foo: string }>('key1');
      expect(result!.value).toEqual({ foo: 'bar' });
    });

    it('returns null on corrupt JSON without deleting the key', async () => {
      await mockClient.set('bad', '{not json');
      const result = await adapter.get('bad');
      expect(result).toBeNull();
      // Reads must not delete: it would race a concurrent writer, and with an
      // empty prefix it would reach keys this adapter does not own.
      expect(mockClient.delete).not.toHaveBeenCalled();
    });

    it('returns null for a corrupt prefixed key without deleting it', async () => {
      const prefixed = new MemcacheAdapter({
        client: mockClient,
        prefix: 'app:',
      });
      await mockClient.set('app:bad', '{not json');
      const result = await prefixed.get('bad');
      expect(result).toBeNull();
      expect(mockClient.delete).not.toHaveBeenCalled();
    });
  });

  describe('set', () => {
    it('should store value with JSON serialization', async () => {
      await adapter.set('key1', 'value1');
      expect(mockClient.set).toHaveBeenCalledWith(
        'key1',
        expect.stringContaining('"value":"value1"'),
        { expires: 0 },
      );
    });

    it('should convert TTL from ms to seconds', async () => {
      await adapter.set('key1', 'value1', 5000);
      expect(mockClient.set).toHaveBeenCalledWith('key1', expect.any(String), {
        expires: 5,
      });
    });

    it('should ceil fractional TTL seconds', async () => {
      await adapter.set('key1', 'value1', 1500);
      expect(mockClient.set).toHaveBeenCalledWith('key1', expect.any(String), {
        expires: 2,
      });
    });
  });

  describe('delete', () => {
    it('should call delete on the memjs client', async () => {
      await adapter.delete('key1');
      expect(mockClient.delete).toHaveBeenCalledWith('key1');
    });
  });

  describe.each(['clear', 'flushAll'] as const)('%s', (method) => {
    it('refuses to flush the whole server by default, prefix or not', async () => {
      const prefixed = new MemcacheAdapter({ client: mockClient, prefix: 'app:' });
      await expect(adapter[method]()).rejects.toThrow(/allowGlobalFlush/);
      await expect(prefixed[method]()).rejects.toThrow(/allowGlobalFlush/);
      expect(mockClient.flush).not.toHaveBeenCalled();
    });

    it('flushes when allowGlobalFlush is set', async () => {
      const a = new MemcacheAdapter({ client: mockClient, allowGlobalFlush: true });
      await a[method]();
      expect(mockClient.flush).toHaveBeenCalledTimes(1);
    });
  });

  describe('values JSON cannot represent', () => {
    it('leaves the existing value alone', async () => {
      await adapter.set('k', 'good');
      await adapter.set('k', () => 1);
      expect((await adapter.get('k'))?.value).toBe('good');
    });
  });

  describe('keys', () => {
    it('should throw because Memcached does not support key enumeration', async () => {
      await expect(adapter.keys()).rejects.toThrow('does not support key enumeration');
    });
  });

  describe('prefix support', () => {
    it('should prepend prefix to all keys', async () => {
      const prefixed = new MemcacheAdapter({
        client: mockClient,
        prefix: 'myapp:',
      });

      await prefixed.set('key1', 'value1');
      expect(mockClient.set).toHaveBeenCalledWith(
        'myapp:key1',
        expect.any(String),
        expect.any(Object),
      );
    });

    it('should prepend prefix when getting', async () => {
      const prefixed = new MemcacheAdapter({
        client: mockClient,
        prefix: 'cache:',
      });

      await prefixed.get('key1');
      expect(mockClient.get).toHaveBeenCalledWith('cache:key1');
    });

    it('should prepend prefix when deleting', async () => {
      const prefixed = new MemcacheAdapter({
        client: mockClient,
        prefix: 'cache:',
      });

      await prefixed.delete('key1');
      expect(mockClient.delete).toHaveBeenCalledWith('cache:key1');
    });
  });

  describe('TTLs over 30 days', () => {
    it('converts TTLs over 30 days to an absolute unix timestamp', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-11T00:00:00Z'));
      try {
        const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;
        await adapter.set('k', 'v', sixtyDaysMs);
        const expectedAbsolute = Math.ceil((Date.now() + sixtyDaysMs) / 1000);
        expect(mockClient.set).toHaveBeenCalledWith('k', expect.any(String), {
          expires: expectedAbsolute,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends exactly 30 days as a relative TTL (not absolute)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-11T00:00:00Z'));
      try {
        const thirtyDaysMs = 60 * 60 * 24 * 30 * 1000;
        await adapter.set('k', 'v', thirtyDaysMs);
        expect(mockClient.set).toHaveBeenCalledWith('k', expect.any(String), {
          expires: 2592000,
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('defaultTtlMs', () => {
    it('should use defaultTtlMs when no ttlMs is passed', async () => {
      const a = new MemcacheAdapter({
        client: mockClient,
        defaultTtlMs: 5000,
      });

      await a.set('key1', 'value1');
      expect(mockClient.set).toHaveBeenCalledWith('key1', expect.any(String), {
        expires: 5,
      });
    });

    it('should use caller-provided ttlMs over defaultTtlMs', async () => {
      const a = new MemcacheAdapter({
        client: mockClient,
        defaultTtlMs: 5000,
      });

      await a.set('key1', 'value1', 60000);
      // explicit 60000ms wins over defaultTtlMs 5000ms → 60 seconds
      expect(mockClient.set).toHaveBeenCalledWith('key1', expect.any(String), {
        expires: 60,
      });
    });

    it('should cap ttlMs at maxTtlMs', async () => {
      const a = new MemcacheAdapter({
        client: mockClient,
        maxTtlMs: 5000,
      });

      await a.set('key1', 'value1', 60000);
      // maxTtlMs 5000ms caps the 60000ms → 5 seconds
      expect(mockClient.set).toHaveBeenCalledWith('key1', expect.any(String), {
        expires: 5,
      });
    });
  });

  describe('client-level expires default', () => {
    function clientWithDefault(expires: number): Client {
      return Object.assign(createMockClient(), { options: { expires } });
    }

    it('records the client default in the envelope for entries without a TTL', async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      try {
        const client = clientWithDefault(300);
        const a = new MemcacheAdapter({ client });

        await a.set('k', 'v');

        // memjs would replace expires: 0 with its 300s default anyway; the
        // envelope must say so instead of claiming the entry is permanent.
        expect(client.set).toHaveBeenCalledWith('k', expect.any(String), {
          expires: 300,
        });
        expect(await a.getTtl('k')).toEqual({
          kind: 'expiring',
          ttlMs: 300_000,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('still prefers an explicit or adapter-default TTL', async () => {
      const client = clientWithDefault(300);
      const a = new MemcacheAdapter({ client, defaultTtlMs: 5000 });

      await a.set('k1', 'v');
      await a.set('k2', 'v', 60_000);

      expect(client.set).toHaveBeenCalledWith('k1', expect.any(String), {
        expires: 5,
      });
      expect(client.set).toHaveBeenCalledWith('k2', expect.any(String), {
        expires: 60,
      });
    });

    it('keeps entries permanent when the client has no default', async () => {
      const a = new MemcacheAdapter({ client: clientWithDefault(0) });
      await a.set('k', 'v');
      expect(await a.getTtl('k')).toEqual({ kind: 'permanent' });
    });
  });

  describe('key length limit', () => {
    it('rejects keys over 250 bytes, prefix included, without a round trip', async () => {
      const a = new MemcacheAdapter({ client: mockClient, prefix: 'app:' });
      const key = 'x'.repeat(247); // 4 + 247 = 251 bytes

      await expect(a.get(key)).rejects.toThrow(RangeError);
      await expect(a.set(key, 'v')).rejects.toThrow(/at most 250/);
      await expect(a.delete(key)).rejects.toThrow(RangeError);
      expect(mockClient.get).not.toHaveBeenCalled();
      expect(mockClient.set).not.toHaveBeenCalled();
      expect(mockClient.delete).not.toHaveBeenCalled();
    });

    it('measures UTF-8 bytes, not UTF-16 code units', async () => {
      const a = new MemcacheAdapter({ client: mockClient });
      // 126 two-byte characters = 252 bytes but only 126 code units.
      await expect(a.get('é'.repeat(126))).rejects.toThrow(RangeError);
      // 62 four-byte emoji = 248 bytes (124 code units) — allowed...
      await expect(a.get('😀'.repeat(62))).resolves.toBeNull();
      // ...and 63 three-byte characters = 189 bytes plus 62 ASCII = 251.
      await expect(a.get('€'.repeat(63) + 'x'.repeat(62))).rejects.toThrow(RangeError);
    });

    it('accepts a key of exactly 250 bytes', async () => {
      const a = new MemcacheAdapter({ client: mockClient, prefix: 'app:' });
      const key = 'x'.repeat(246);
      await a.set(key, 'v');
      expect((await a.get(key))?.value).toBe('v');
    });

    it('rejects a prefix that leaves no room for a key', () => {
      expect(() => new MemcacheAdapter({ client: mockClient, prefix: 'p'.repeat(250) })).toThrow(
        /prefix/,
      );
    });
  });
});
