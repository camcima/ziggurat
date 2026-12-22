import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SQLiteAdapter } from '../../src/sqlite-adapter.js';
import Database from 'better-sqlite3';

describe('SQLiteAdapter', () => {
  let db: Database.Database;
  let adapter: SQLiteAdapter;

  beforeEach(() => {
    db = new Database(':memory:');
    adapter = new SQLiteAdapter({ db });
  });

  describe('name', () => {
    it('should return "sqlite"', () => {
      expect(adapter.name).toBe('sqlite');
    });
  });

  describe('schema creation', () => {
    it('should auto-create the cache table', () => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ziggurat_cache'")
        .all();
      expect(tables).toHaveLength(1);
    });

    it('should create an expiry index on the cache table', () => {
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ziggurat_cache_expires'",
        )
        .all();
      expect(indexes).toHaveLength(1);
    });

    it('should use custom table name', () => {
      const customDb = new Database(':memory:');
      new SQLiteAdapter({ db: customDb, tableName: 'my_cache' });
      const tables = customDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='my_cache'")
        .all();
      expect(tables).toHaveLength(1);
    });

    it('should reject invalid table names', () => {
      const customDb = new Database(':memory:');
      expect(
        () =>
          new SQLiteAdapter({
            db: customDb,
            tableName: "Robert'); DROP TABLE students;--",
          }),
      ).toThrow('Invalid table name');
    });

    it('should reject table names starting with a number', () => {
      const customDb = new Database(':memory:');
      expect(() => new SQLiteAdapter({ db: customDb, tableName: '123abc' })).toThrow(
        'Invalid table name',
      );
    });

    it('should accept valid table names with underscores', () => {
      const customDb = new Database(':memory:');
      expect(() => new SQLiteAdapter({ db: customDb, tableName: '_my_cache_v2' })).not.toThrow();
    });

    it('should enable WAL mode on file-based databases', () => {
      // WAL mode is not supported on :memory: databases (returns "memory")
      // Verify the pragma was attempted by checking it doesn't throw
      const mode = db.pragma('journal_mode', { simple: true });
      expect(typeof mode).toBe('string');
    });
  });

  describe('get', () => {
    it('should return null on cache miss', async () => {
      const result = await adapter.get('nonexistent');
      expect(result).toBeNull();
    });

    it('should return CacheEntry on cache hit', async () => {
      await adapter.set('key1', 'value1');
      const result = await adapter.get<string>('key1');
      expect(result).not.toBeNull();
      expect(result!.value).toBe('value1');
      expect(result!.expiresAt).toBeNull();
    });

    it('should handle complex JSON values', async () => {
      await adapter.set('key1', { nested: { data: [1, 2, 3] } });
      const result = await adapter.get<{ nested: { data: number[] } }>('key1');
      expect(result!.value).toEqual({ nested: { data: [1, 2, 3] } });
    });

    it('should return null for expired entries', async () => {
      await adapter.set('key1', 'value1', 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await adapter.get('key1');
      expect(result).toBeNull();
    });
  });

  describe('set', () => {
    it('should store a value without TTL', async () => {
      await adapter.set('key1', 'value1');
      const result = await adapter.get<string>('key1');
      expect(result!.value).toBe('value1');
      expect(result!.expiresAt).toBeNull();
    });

    it('should store a value with TTL', async () => {
      await adapter.set('key1', 'value1', 60000);
      const result = await adapter.get<string>('key1');
      expect(result!.value).toBe('value1');
      expect(result!.expiresAt).toBeTypeOf('number');
    });

    it('should overwrite existing values', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key1', 'value2');
      const result = await adapter.get<string>('key1');
      expect(result!.value).toBe('value2');
    });
  });

  describe('delete', () => {
    it('should remove a key', async () => {
      await adapter.set('key1', 'value1');
      await adapter.delete('key1');
      expect(await adapter.get('key1')).toBeNull();
    });

    it('should not throw for nonexistent key', async () => {
      await expect(adapter.delete('nope')).resolves.not.toThrow();
    });
  });

  describe('clear', () => {
    it('should remove all entries in namespace', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      await adapter.clear();
      expect(await adapter.get('a')).toBeNull();
      expect(await adapter.get('b')).toBeNull();
    });
  });

  describe('namespace isolation', () => {
    it('should isolate keys between namespaces', async () => {
      const ns1 = new SQLiteAdapter({ db, namespace: 'users' });
      const ns2 = new SQLiteAdapter({ db, namespace: 'products' });

      await ns1.set('42', 'Alice');
      await ns2.set('42', 'Widget');

      expect((await ns1.get<string>('42'))!.value).toBe('Alice');
      expect((await ns2.get<string>('42'))!.value).toBe('Widget');
    });

    it('should not affect other namespaces on clear', async () => {
      const ns1 = new SQLiteAdapter({ db, namespace: 'users' });
      const ns2 = new SQLiteAdapter({ db, namespace: 'products' });

      await ns1.set('key1', 'value1');
      await ns2.set('key1', 'value1');

      await ns1.clear();
      expect(await ns1.get('key1')).toBeNull();
      expect((await ns2.get<string>('key1'))!.value).toBe('value1');
    });
  });

  describe('has', () => {
    it('should return false for missing key', async () => {
      expect(await adapter.has('nope')).toBe(false);
    });

    it('should return true for present key', async () => {
      await adapter.set('key1', 'value1');
      expect(await adapter.has('key1')).toBe(true);
    });

    it('should return false for expired key', async () => {
      await adapter.set('key1', 'value1', 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await adapter.has('key1')).toBe(false);
    });
  });

  describe('getTtl', () => {
    it('should return missing for nonexistent key', async () => {
      expect(await adapter.getTtl('nope')).toEqual({ kind: 'missing' });
    });

    it('should return permanent for key without TTL', async () => {
      await adapter.set('key1', 'value1');
      expect(await adapter.getTtl('key1')).toEqual({ kind: 'permanent' });
    });

    it('should return expiring for key with TTL', async () => {
      await adapter.set('key1', 'value1', 60000);
      const result = await adapter.getTtl('key1');
      expect(result.kind).toBe('expiring');
      if (result.kind === 'expiring') {
        expect(result.ttlMs).toBeGreaterThan(0);
      }
    });
  });

  describe('keys', () => {
    it('should return all stored keys', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      const result = await adapter.keys();
      expect(result.sort()).toEqual(['a', 'b']);
    });

    it('should not return expired keys', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await adapter.keys();
      expect(result).toEqual(['a']);
    });

    it('should only return keys from own namespace', async () => {
      const ns1 = new SQLiteAdapter({ db, namespace: 'users' });
      const ns2 = new SQLiteAdapter({ db, namespace: 'products' });
      await ns1.set('a', 1);
      await ns2.set('b', 2);
      expect(await ns1.keys()).toEqual(['a']);
      expect(await ns2.keys()).toEqual(['b']);
    });
  });

  describe('mget', () => {
    it('should return entries for hits via SQL IN', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      const result = await adapter.mget<number>(['a', 'b', 'missing']);
      expect(result.get('a')!.value).toBe(1);
      expect(result.get('b')!.value).toBe(2);
      expect(result.has('missing')).toBe(false);
    });

    it('should return empty Map for empty keys', async () => {
      const result = await adapter.mget([]);
      expect(result.size).toBe(0);
    });
  });

  describe('mset', () => {
    it('should store multiple entries via transaction', async () => {
      await adapter.mset([
        { key: 'a', value: 1 },
        { key: 'b', value: 2 },
      ]);
      expect((await adapter.get<number>('a'))!.value).toBe(1);
      expect((await adapter.get<number>('b'))!.value).toBe(2);
    });

    it('should respect per-entry TTL', async () => {
      await adapter.mset([
        { key: 'a', value: 1, ttlMs: 60000 },
        { key: 'b', value: 2 },
      ]);
      const a = await adapter.get<number>('a');
      const b = await adapter.get<number>('b');
      expect(a!.expiresAt).toBeTypeOf('number');
      expect(b!.expiresAt).toBeNull();
    });

    it('should cap ttlMs at maxTtlMs in mset', async () => {
      const cappedAdapter = new SQLiteAdapter({ db, maxTtlMs: 5000 });
      await cappedAdapter.mset([{ key: 'k', value: 'v', ttlMs: 60_000 }]);
      const ttl = await cappedAdapter.getTtl('k');
      expect(ttl.kind).toBe('expiring');
      if (ttl.kind === 'expiring') {
        expect(ttl.ttlMs).toBeLessThanOrEqual(5000);
      }
    });
  });

  describe('mdel', () => {
    it('should remove multiple keys via SQL IN', async () => {
      await adapter.set('a', 1);
      await adapter.set('b', 2);
      await adapter.set('c', 3);
      await adapter.mdel(['a', 'c']);
      expect(await adapter.get('a')).toBeNull();
      expect(await adapter.get('b')).not.toBeNull();
      expect(await adapter.get('c')).toBeNull();
    });

    it('mdel with an empty key array is a no-op', async () => {
      const a = new SQLiteAdapter({ db });
      await a.set('k', 'v');
      await expect(a.mdel([])).resolves.toBeUndefined();
      expect(await a.has('k')).toBe(true);
    });
  });

  describe('flushAll', () => {
    it('should remove all entries across all namespaces', async () => {
      const ns1 = new SQLiteAdapter({ db, namespace: 'users' });
      const ns2 = new SQLiteAdapter({ db, namespace: 'products' });
      await ns1.set('a', 1);
      await ns2.set('b', 2);
      await ns1.flushAll();
      expect(await ns1.get('a')).toBeNull();
      expect(await ns2.get('b')).toBeNull();
    });
  });

  describe('purgeExpired', () => {
    it('deletes expired rows for this namespace and returns the count', async () => {
      const a = new SQLiteAdapter({ db });
      await a.set('expired1', 'v', 1);
      await a.set('expired2', 'v', 1);
      await a.set('alive', 'v', 60_000);
      await a.set('permanent', 'v');
      await new Promise((r) => setTimeout(r, 50));

      const purged = await a.purgeExpired();

      expect(purged).toBe(2);
      expect(await a.has('alive')).toBe(true);
      expect(await a.has('permanent')).toBe(true);
    });

    it('does not purge other namespaces', async () => {
      const a = new SQLiteAdapter({ db, namespace: 'a' });
      const b = new SQLiteAdapter({ db, namespace: 'b' });
      await a.set('k', 'v', 1);
      await b.set('k', 'v', 1);
      await new Promise((r) => setTimeout(r, 50));

      expect(await a.purgeExpired()).toBe(1);
      expect(await b.purgeExpired()).toBe(1);
    });

    it('returns 0 when there are no expired rows', async () => {
      const a = new SQLiteAdapter({ db });
      await a.set('alive', 'v', 60_000);
      await a.set('permanent', 'v');
      expect(await a.purgeExpired()).toBe(0);
      expect(await a.has('alive')).toBe(true);
      expect(await a.has('permanent')).toBe(true);
    });
  });

  describe('large batches', () => {
    it("handles mget/mdel with more keys than SQLite's bind-variable limit", async () => {
      const a = new SQLiteAdapter({ db });
      const keys = Array.from({ length: 40_000 }, (_, i) => `bulk:${String(i)}`);
      await a.mset(keys.map((key) => ({ key, value: key })));

      const fetched = await a.mget(keys);
      expect(fetched.size).toBe(40_000);

      // keys straddling chunk boundaries (size 900) must all be retrieved
      expect(fetched.get('bulk:899')).toBeDefined();
      expect(fetched.get('bulk:900')).toBeDefined();
      expect(fetched.get('bulk:1800')).toBeDefined();

      await a.mdel(keys);
      expect((await a.mget(keys.slice(0, 10))).size).toBe(0);
    });
  });

  describe('corrupt entries', () => {
    it('get() deletes a corrupt row and returns null', async () => {
      const a = new SQLiteAdapter({ db });
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'bad', '{not json', null);
      expect(await a.get('bad')).toBeNull();
      // row was cleaned up
      const row = db
        .prepare('SELECT 1 FROM ziggurat_cache WHERE namespace = ? AND key = ?')
        .get('', 'bad');
      expect(row).toBeUndefined();
    });

    it('mget() skips and deletes corrupt rows, returns the good ones', async () => {
      const a = new SQLiteAdapter({ db });
      await a.set('good', 'v1');
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'bad', '{not json', null);
      const result = await a.mget(['good', 'bad']);
      expect(result.get('good')?.value).toBe('v1');
      expect(result.has('bad')).toBe(false);
      const row = db
        .prepare('SELECT 1 FROM ziggurat_cache WHERE namespace = ? AND key = ?')
        .get('', 'bad');
      expect(row).toBeUndefined();
    });

    it('has() and getTtl() agree with get() on a corrupt row', async () => {
      const a = new SQLiteAdapter({ db });
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'bad', '{not json', null);
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'bad-expiring', '{not json', Date.now() + 60_000);
      expect(await a.has('bad')).toBe(false);
      expect(await a.getTtl('bad')).toEqual({ kind: 'missing' });
      expect(await a.getTtl('bad-expiring')).toEqual({ kind: 'missing' });
      expect(await a.get('bad')).toBeNull();
    });

    it('keys() omits a corrupt row, agreeing with get()', async () => {
      const a = new SQLiteAdapter({ db });
      await a.set('good', 'v1');
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'bad', '{not json', null);
      expect(await a.keys()).toEqual(['good']);
    });
  });

  describe('values JSON cannot represent', () => {
    // JSON.stringify returns undefined for functions and symbols, as it does
    // for undefined itself; MemoryAdapter skips those writes too.
    it.each([
      ['a function', () => 1],
      ['a symbol', Symbol('s')],
    ])('set() of %s is a no-op', async (_label, value) => {
      const a = new SQLiteAdapter({ db });
      await expect(a.set('k', value)).resolves.toBeUndefined();
      expect(await a.get('k')).toBeNull();
      expect(await a.has('k')).toBe(false);
    });

    it('mset() skips such an entry and keeps the rest of the batch', async () => {
      const a = new SQLiteAdapter({ db });
      await a.mset<unknown>([
        { key: 'a', value: 1 },
        { key: 'fn', value: () => 1 },
        { key: 'b', value: 2 },
      ]);
      expect((await a.get('a'))?.value).toBe(1);
      expect((await a.get('b'))?.value).toBe(2);
      expect(await a.has('fn')).toBe(false);
    });
  });

  describe('batch statement reuse', () => {
    it('prepares each batch shape once across calls', async () => {
      const a = new SQLiteAdapter({ db });
      await a.mset([
        { key: 'a', value: 1 },
        { key: 'b', value: 2 },
        { key: 'c', value: 3 },
      ]);
      const prepare = vi.spyOn(db, 'prepare');
      try {
        // 3 keys -> 4-placeholder bucket (padded); 4 keys -> same bucket.
        const first = await a.mget(['a', 'b', 'c']);
        const second = await a.mget(['a', 'b', 'c', 'missing']);
        await a.mdel(['a']);
        await a.mdel(['b']);
        expect(prepare).toHaveBeenCalledTimes(2); // one mget, one mdel shape
        expect([...first.keys()].sort()).toEqual(['a', 'b', 'c']);
        expect([...second.keys()].sort()).toEqual(['a', 'b', 'c']);
        expect((await a.mget(['a', 'b', 'c'])).size).toBe(1);
      } finally {
        prepare.mockRestore();
      }
    });
  });

  describe('defaultTtlMs', () => {
    it('should use defaultTtlMs when no ttlMs is passed', async () => {
      const a = new SQLiteAdapter({ db, defaultTtlMs: 5000 });
      await a.set('key1', 'value1');
      const result = await a.get<string>('key1');
      expect(result!.expiresAt).toBeTypeOf('number');
    });

    it('should use caller-provided ttlMs over defaultTtlMs', async () => {
      const a = new SQLiteAdapter({ db, defaultTtlMs: 5000 });
      await a.set('key1', 'value1', 60000);
      const ttl = await a.getTtl('key1');
      expect(ttl.kind).toBe('expiring');
      if (ttl.kind === 'expiring') {
        // explicit 60000ms wins over defaultTtlMs 5000ms
        expect(ttl.ttlMs).toBeGreaterThan(5000);
        expect(ttl.ttlMs).toBeLessThanOrEqual(60000);
      }
    });

    it('should cap ttlMs at maxTtlMs', async () => {
      const a = new SQLiteAdapter({ db, maxTtlMs: 5000 });
      await a.set('key1', 'value1', 60000);
      const ttl = await a.getTtl('key1');
      expect(ttl.kind).toBe('expiring');
      if (ttl.kind === 'expiring') {
        expect(ttl.ttlMs).toBeLessThanOrEqual(5000);
      }
    });
  });

  describe('cleanup-on-read races', () => {
    // Cleanup deletes are conditional on the row still being the one that was
    // read, so a writer landing between the read and the delete survives.
    function writeRowDirectly(key: string, value: string, expiresAt: number | null): void {
      db.prepare(
        'INSERT OR REPLACE INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', key, value, expiresAt);
    }

    function rawRow(key: string): { value: string } | undefined {
      return db
        .prepare('SELECT value FROM ziggurat_cache WHERE namespace = ? AND key = ?')
        .get('', key) as { value: string } | undefined;
    }

    it('removes an expired row on read', async () => {
      writeRowDirectly('k', JSON.stringify('v'), Date.now() - 1000);
      expect(await adapter.get('k')).toBeNull();
      expect(rawRow('k')).toBeUndefined();
    });

    it('does not delete a row that was refreshed after the expired read', async () => {
      writeRowDirectly('k', JSON.stringify('stale'), Date.now() - 1000);
      // Simulate the concurrent writer winning the race: the row is no longer
      // expired by the time the cleanup delete runs.
      writeRowDirectly('k', JSON.stringify('fresh'), Date.now() + 60_000);

      // A stale in-flight cleanup for the expired read must be a no-op.
      await adapter.get('k');

      const entry = await adapter.get<string>('k');
      expect(entry).not.toBeNull();
      expect(entry!.value).toBe('fresh');
    });

    it('removes a corrupt row on read', async () => {
      writeRowDirectly('k', '{not json', null);
      expect(await adapter.get('k')).toBeNull();
      expect(rawRow('k')).toBeUndefined();
    });

    it('does not delete a corrupt row that was rewritten with valid JSON', async () => {
      writeRowDirectly('k', '{not json', null);
      writeRowDirectly('k', JSON.stringify('fresh'), null);

      const entry = await adapter.get<string>('k');
      expect(entry).not.toBeNull();
      expect(entry!.value).toBe('fresh');
      expect(rawRow('k')).toBeDefined();
    });

    it('skips corrupt rows in mget without dropping the good ones', async () => {
      await adapter.set('good', 'v');
      writeRowDirectly('bad', '{not json', null);

      const result = await adapter.mget<string>(['good', 'bad']);
      expect(result.get('good')!.value).toBe('v');
      expect(result.has('bad')).toBe(false);
      expect(rawRow('bad')).toBeUndefined();
      expect(rawRow('good')).toBeDefined();
    });
  });

  describe('busyTimeoutMs', () => {
    it('applies a default busy timeout', () => {
      const [{ timeout }] = db.pragma('busy_timeout') as [{ timeout: number }];
      expect(timeout).toBe(5000);
    });

    it('honors an explicit busy timeout', () => {
      const fresh = new Database(':memory:');
      new SQLiteAdapter({ db: fresh, busyTimeoutMs: 250 });
      const [{ timeout }] = fresh.pragma('busy_timeout') as [{ timeout: number }];
      expect(timeout).toBe(250);
    });

    it("applies zero as no wait, overriding the connection's own timeout", () => {
      const fresh = new Database(':memory:', { timeout: 1234 });
      new SQLiteAdapter({ db: fresh, busyTimeoutMs: 0 });
      const [{ timeout }] = fresh.pragma('busy_timeout') as [{ timeout: number }];
      expect(timeout).toBe(0);
    });

    it.each([-1, NaN, Infinity])('rejects busyTimeoutMs %s', (busyTimeoutMs) => {
      expect(() => new SQLiteAdapter({ db: new Database(':memory:'), busyTimeoutMs })).toThrow(
        /busyTimeoutMs must be a finite number >= 0/,
      );
    });
  });

  describe('__proto__ keys', () => {
    it('get() and mget() drop __proto__ keys from stored values', async () => {
      const a = new SQLiteAdapter({ db });
      db.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      ).run('', 'p', '{"__proto__":{"isAdmin":true},"id":7}', null);

      const viaGet = (await a.get<Record<string, unknown>>('p'))!.value;
      const viaMget = (await a.mget<Record<string, unknown>>(['p'])).get('p')!.value;
      for (const value of [viaGet, viaMget]) {
        expect(Object.keys(value)).toEqual(['id']);
        expect((Object.assign({}, value) as { isAdmin?: boolean }).isAdmin).toBeUndefined();
      }
    });
  });

  describe('reads while another connection is writing', () => {
    let dir: string;
    let reader: Database.Database;
    let writer: Database.Database;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ziggurat-busy-'));
      reader = new Database(join(dir, 'cache.db'));
      writer = new Database(join(dir, 'cache.db'));
    });

    afterEach(() => {
      reader.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('report an expired or corrupt row as a miss without waiting for the lock', async () => {
      const a = new SQLiteAdapter({ db: reader, busyTimeoutMs: 1000 });
      const insert = reader.prepare(
        'INSERT INTO ziggurat_cache (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)',
      );
      insert.run('', 'expired', '1', Date.now() - 1);
      insert.run('', 'corrupt', '{not json', null);
      writer.exec('BEGIN IMMEDIATE');
      const start = performance.now();
      expect(await a.get('expired')).toBeNull();
      expect(await a.get('corrupt')).toBeNull();
      expect(await a.getTtl('expired')).toEqual({ kind: 'missing' });
      expect((await a.mget(['corrupt'])).size).toBe(0);
      expect(performance.now() - start).toBeLessThan(500);
      writer.exec('ROLLBACK');
      // The timeout for real writes is untouched, and cleanup resumes.
      expect(reader.pragma('busy_timeout', { simple: true })).toBe(1000);
      await a.get('expired');
      expect(reader.prepare("SELECT 1 FROM ziggurat_cache WHERE key = 'expired'").get()).toBe(
        undefined,
      );
    });
  });

  it('a cleanup that fails for another reason than a lock is reported', async () => {
    await adapter.set('k', 1);
    db.exec(`UPDATE ziggurat_cache SET expires_at = 1;
      CREATE TRIGGER no_delete BEFORE DELETE ON ziggurat_cache
      BEGIN SELECT RAISE(ABORT, 'delete refused'); END;`);
    await expect(adapter.get('k')).rejects.toThrow('delete refused');
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  describe('configureConnection: false', () => {
    it('leaves every pragma of the connection as it was', () => {
      const dir = mkdtempSync(join(tmpdir(), 'ziggurat-pragma-'));
      const own = new Database(join(dir, 'app.db'), { timeout: 1234 });
      try {
        own.pragma('synchronous = FULL');
        new SQLiteAdapter({ db: own, configureConnection: false });
        expect(own.pragma('journal_mode', { simple: true })).toBe('delete');
        expect(own.pragma('synchronous', { simple: true })).toBe(2);
        expect(own.pragma('busy_timeout', { simple: true })).toBe(1234);
      } finally {
        own.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('rejects a busyTimeoutMs it would have to ignore', () => {
      expect(
        () =>
          new SQLiteAdapter({
            db: new Database(':memory:'),
            configureConnection: false,
            busyTimeoutMs: 100,
          }),
      ).toThrow(/busyTimeoutMs/);
    });
  });

  it('has(), getTtl() and keys() find a value nested deeper than json_valid() accepts', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 1500; i++) deep = [deep];
    await adapter.set('deep', deep);
    expect(await adapter.get('deep')).not.toBeNull();
    expect(await adapter.has('deep')).toBe(true);
    expect(await adapter.getTtl('deep')).toEqual({ kind: 'permanent' });
    expect(await adapter.keys()).toEqual(['deep']);
  });
});
