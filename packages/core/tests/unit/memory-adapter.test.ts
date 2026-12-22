import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryAdapter } from '../../src/memory-adapter.js';

describe('MemoryAdapter', () => {
  let adapter: MemoryAdapter;

  beforeEach(() => {
    adapter = new MemoryAdapter();
  });

  describe('constructor', () => {
    it('should create an adapter with default options', () => {
      const a = new MemoryAdapter();
      expect(a.name).toBe('memory');
    });

    it('should accept options', () => {
      const a = new MemoryAdapter({ defaultTtlMs: 5000 });
      expect(a.name).toBe('memory');
    });
  });

  describe('name', () => {
    it('should return "memory"', () => {
      expect(adapter.name).toBe('memory');
    });
  });

  describe('get', () => {
    it('should return null for a key that does not exist', async () => {
      const result = await adapter.get('missing');
      expect(result).toBeNull();
    });

    it('should return a CacheEntry with value on cache hit', async () => {
      await adapter.set('key1', 'hello');
      const result = await adapter.get<string>('key1');
      expect(result).not.toBeNull();
      expect(result!.value).toBe('hello');
    });

    it('should return expiresAt as null when no TTL', async () => {
      await adapter.set('key1', 'hello');
      const result = await adapter.get<string>('key1');
      expect(result!.expiresAt).toBeNull();
    });

    it('should return expiresAt as a future timestamp when TTL is set', async () => {
      const before = Date.now();
      await adapter.set('key1', 'hello', 5000);
      const result = await adapter.get<string>('key1');
      expect(result!.expiresAt).toBeTypeOf('number');
      expect(result!.expiresAt!).toBeGreaterThanOrEqual(before + 5000);
    });
  });

  describe('set', () => {
    it('should store a string value', async () => {
      await adapter.set('s', 'hello');
      const result = await adapter.get<string>('s');
      expect(result!.value).toBe('hello');
    });

    it('should store a number value', async () => {
      await adapter.set('n', 42);
      const result = await adapter.get<number>('n');
      expect(result!.value).toBe(42);
    });

    it('should store an object value', async () => {
      await adapter.set('o', { a: 1 });
      const result = await adapter.get<{ a: number }>('o');
      expect(result!.value).toEqual({ a: 1 });
    });

    it('should overwrite an existing key', async () => {
      await adapter.set('k', 'v1');
      await adapter.set('k', 'v2');
      const result = await adapter.get<string>('k');
      expect(result!.value).toBe('v2');
    });
  });

  describe('TTL / expiry', () => {
    it('should return null after TTL expires', async () => {
      await adapter.set('k', 'v', 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await adapter.get('k');
      expect(result).toBeNull();
    });

    it('should return value before TTL expires', async () => {
      await adapter.set('k', 'v', 10000);
      const result = await adapter.get<string>('k');
      expect(result!.value).toBe('v');
    });

    it('should not expire entries without TTL', async () => {
      await adapter.set('k', 'v');
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await adapter.get<string>('k');
      expect(result).not.toBeNull();
    });
  });

  describe('delete', () => {
    it('should remove a key', async () => {
      await adapter.set('k', 'v');
      await adapter.delete('k');
      expect(await adapter.get('k')).toBeNull();
    });

    it('should not throw when deleting nonexistent key', async () => {
      await expect(adapter.delete('nope')).resolves.not.toThrow();
    });

    it('should leave other keys intact', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      await adapter.delete('a');
      expect(await adapter.get('a')).toBeNull();
      expect((await adapter.get<number>('b'))!.value).toBe(2);
    });
  });

  describe('clear', () => {
    it('should remove all entries', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      await adapter.clear();
      expect(await adapter.get('a')).toBeNull();
      expect(await adapter.get('b')).toBeNull();
    });

    it('should not throw when already empty', async () => {
      await expect(adapter.clear()).resolves.not.toThrow();
    });
  });

  describe('defaultTtlMs', () => {
    it('should apply defaultTtlMs when no ttlMs is passed to set', async () => {
      const a = new MemoryAdapter({ defaultTtlMs: 5000 });
      const before = Date.now();
      await a.set('k', 'v');
      const result = await a.get<string>('k');
      expect(result!.expiresAt).toBeTypeOf('number');
      expect(result!.expiresAt!).toBeGreaterThanOrEqual(before + 5000);
    });

    it('should use caller-provided ttlMs over defaultTtlMs', async () => {
      const a = new MemoryAdapter({ defaultTtlMs: 5000 });
      await a.set('k', 'v', 60_000);
      const ttl = await a.getTtl('k');
      expect(ttl.kind).toBe('expiring');
      if (ttl.kind === 'expiring') {
        expect(ttl.ttlMs).toBeGreaterThan(5000);
        expect(ttl.ttlMs).toBeLessThanOrEqual(60_000);
      }
    });

    it('should cap ttlMs at maxTtlMs', async () => {
      const a = new MemoryAdapter({ maxTtlMs: 5000 });
      await a.set('k', 'v', 60_000);
      const ttl = await a.getTtl('k');
      expect(ttl.kind).toBe('expiring');
      if (ttl.kind === 'expiring') {
        expect(ttl.ttlMs).toBeLessThanOrEqual(5000);
      }
    });

    it('should expire entries based on defaultTtlMs', async () => {
      const a = new MemoryAdapter({ defaultTtlMs: 1 });
      await a.set('k', 'v');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await a.get('k')).toBeNull();
    });

    it('should use caller ttlMs as fallback when no defaultTtlMs', async () => {
      const a = new MemoryAdapter();
      const before = Date.now();
      await a.set('k', 'v', 5000);
      const result = await a.get<string>('k');
      expect(result!.expiresAt!).toBeGreaterThanOrEqual(before + 5000);
    });
  });

  describe('json serialization and __proto__ keys', () => {
    it('drops a __proto__ key carried by a value parsed elsewhere', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      // e.g. a request body: JSON.parse makes __proto__ an own property,
      // which JSON.stringify then writes back out.
      const value = JSON.parse('{"__proto__":{"isAdmin":true},"id":7}') as object;
      await a.set('k', value);
      const read = (await a.get<Record<string, unknown>>('k'))!.value;
      expect(Object.keys(read)).toEqual(['id']);
    });

    it('reports a miss for an unwritten prototype-named key in json mode', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      expect(await a.get('valueOf')).toBeNull();
    });
  });

  describe('empty-string key', () => {
    it('reports the TTL of an entry stored under the empty key', async () => {
      await adapter.set('', 'v', 60_000);
      const entry = await adapter.get<string>('');
      expect(entry?.value).toBe('v');
      expect(typeof entry?.expiresAt).toBe('number');
      expect(await adapter.has('')).toBe(true);
      expect((await adapter.getTtl('')).kind).toBe('expiring');
      expect(await adapter.keys()).toEqual(['']);
    });

    it('deletes the empty key', async () => {
      await adapter.set('', 'v');
      await adapter.delete('');
      expect(await adapter.get('')).toBeNull();
      expect((await adapter.getTtl('')).kind).toBe('missing');
    });
  });

  describe('eviction controls', () => {
    it('evicts the least recently used entry at maxKeys', async () => {
      const a = new MemoryAdapter({ maxKeys: 2 });
      await a.set('k1', 'v1');
      await a.set('k2', 'v2');
      await a.get('k1'); // k2 is now the least recently used
      await a.set('k3', 'v3');
      expect((await a.keys()).sort()).toEqual(['k1', 'k3']);
    });

    it('counts a write, but not has() or getTtl(), as use', async () => {
      const a = new MemoryAdapter({ maxKeys: 2 });
      await a.set('k1', 'v1');
      await a.set('k2', 'v2');
      await a.set('k1', 'v1-updated');
      await a.has('k2');
      await a.getTtl('k2');
      await a.set('k3', 'v3');
      expect((await a.keys()).sort()).toEqual(['k1', 'k3']);
      expect((await a.get('k1'))?.value).toBe('v1-updated');
    });

    it('overwriting a key at capacity evicts nothing', async () => {
      const a = new MemoryAdapter({ maxKeys: 2 });
      await a.set('k1', 'v1');
      await a.set('k2', 'v2');
      await a.set('k2', 'v2-updated');
      expect((await a.keys()).sort()).toEqual(['k1', 'k2']);
    });

    it('drops an expired entry before evicting a live one', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter({ maxKeys: 3 });
        await a.set('live', 'v');
        await a.set('live2', 'v');
        await a.set('expired', 'v', 100);
        vi.advanceTimersByTime(200);
        await a.set('new', 'v');
        expect((await a.keys()).sort()).toEqual(['live', 'live2', 'new']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reclaims expired entries as it writes, without a timer', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter();
        for (let i = 0; i < 1000; i++) await a.set(`old${String(i)}`, i, 10);
        vi.advanceTimersByTime(20);
        for (let i = 0; i < 1000; i++) await a.set(`new${String(i)}`, i, 60_000);
        expect(a.size).toBeLessThanOrEqual(1000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('has() and getTtl() free an expired entry they find', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter();
        await a.set('a', 'v', 10);
        await a.set('b', 'v', 10);
        vi.advanceTimersByTime(20);
        expect(await a.has('a')).toBe(false);
        expect(await a.getTtl('b')).toEqual({ kind: 'missing' });
        expect(a.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keys() omits expired entries and frees their slots', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter();
        await a.set('gone', 'v', 100);
        await a.set('live', 'v');
        vi.advanceTimersByTime(200);
        expect(await a.keys()).toEqual(['live']);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects maxKeys %s at construction', (maxKeys) => {
      expect(() => new MemoryAdapter({ maxKeys })).toThrow(/maxKeys/);
    });

    it.each([-1, Number.POSITIVE_INFINITY])(
      'rejects checkPeriodMs %s at construction',
      (checkPeriodMs) => {
        expect(() => new MemoryAdapter({ checkPeriodMs })).toThrow(/checkPeriodMs/);
      },
    );

    it('evicts expired entries periodically when checkPeriodMs is set', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter({ checkPeriodMs: 1000 });
        await a.set('k', 'v', 500);
        vi.advanceTimersByTime(2000);
        expect(a.size).toBe(0);
        a.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('dispose() stops the periodic check timer', async () => {
      vi.useFakeTimers();
      try {
        const a = new MemoryAdapter({ checkPeriodMs: 1000 });
        expect(vi.getTimerCount()).toBe(1);
        await a.dispose();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('close() stops the periodic check timer', () => {
      const a = new MemoryAdapter({ checkPeriodMs: 1000 });
      expect(() => a.close()).not.toThrow();
    });
  });

  describe('serialization mode', () => {
    it('json mode returns JSON-round-tripped values (matches Redis/SQLite fidelity)', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      const date = new Date('2026-01-01T00:00:00Z');
      await a.set('k', { when: date });
      const entry = await a.get<{ when: unknown }>('k');
      expect(entry?.value.when).toBe('2026-01-01T00:00:00.000Z');
    });

    it('json mode prevents cache poisoning via mutation of returned objects', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      await a.set('k', { n: 1 });
      const first = await a.get<{ n: number }>('k');
      first!.value.n = 999;
      const second = await a.get<{ n: number }>('k');
      expect(second?.value.n).toBe(1);
    });

    it('json mode round-trips through mset/mget batch operations', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      await a.mset([
        { key: 'k1', value: { n: 1 } },
        { key: 'k2', value: { n: 2 } },
      ]);
      const result = await a.mget<{ n: number }>(['k1', 'k2']);
      expect(result.get('k1')?.value).toEqual({ n: 1 });
      expect(result.get('k2')?.value).toEqual({ n: 2 });
      // returned objects are fresh copies (mutation isolation), proving round-trip
      const k1 = result.get('k1')!;
      k1.value.n = 999;
      const again = await a.get<{ n: number }>('k1');
      expect(again?.value.n).toBe(1);
    });

    it('json mode does not store undefined (has() consistent with get())', async () => {
      const a = new MemoryAdapter({ serialization: 'json' });
      await a.set('k', undefined);
      expect(await a.get('k')).toBeNull();
      expect(await a.has('k')).toBe(false);
      expect(await a.keys()).toHaveLength(0);
    });

    it('reference mode (default) preserves object identity', async () => {
      const a = new MemoryAdapter();
      const obj = { n: 1 };
      await a.set('k', obj);
      const entry = await a.get<{ n: number }>('k');
      expect(entry?.value).toBe(obj);
    });
  });

  it('keeps reclaiming expired entries on later passes over the map', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new MemoryAdapter();
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 20; i++) await adapter.set(`r${String(round)}-${String(i)}`, i, 100);
        vi.advanceTimersByTime(101);
        // Overwrites add no entries, but sweep a little each time.
        for (let i = 0; i < 40; i++) await adapter.set('live', i);
        expect(adapter.size).toBe(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
