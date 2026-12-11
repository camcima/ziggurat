import type { AdapterTtlOptions, CacheEntry, CacheSetEntry, TtlResult } from '@ziggurat-cache/core';
import { BaseCacheAdapter, parseCachedJson } from '@ziggurat-cache/core';
import type Database from 'better-sqlite3';

// Max keys per IN(...) chunk. SQLite caps bound params at 999 (older
// builds) / 32766 (modern). mget binds batch.length + 2 (namespace, now);
// mdel binds batch.length + 1 (namespace). 900 stays safe under 999.
const MAX_BATCH_PARAMS = 900;

/**
 * JSON.stringify is declared as returning string, but returns undefined for
 * functions and symbols. Bound as-is, that becomes SQL NULL and fails the
 * NOT NULL constraint on `value`.
 */
function stringifyOrUndefined(value: unknown): string | undefined {
  return JSON.stringify(value);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Placeholder count used for a batch of `n` keys: the next power of two,
 * capped at MAX_BATCH_PARAMS. Batches are padded up to it so mget()/mdel()
 * need at most ~11 distinct statements, each prepared once and reused.
 */
function placeholderBucket(n: number): number {
  let size = 1;
  while (size < n) size *= 2;
  return Math.min(size, MAX_BATCH_PARAMS);
}

/**
 * Pad a non-empty batch to `size` by repeating its last key. Duplicates in
 * `key IN (...)` match the same row once, so results are unchanged.
 */
function padBatch(batch: readonly string[], size: number): string[] {
  const padded = batch.slice();
  const last = batch[batch.length - 1];
  while (padded.length < size) padded.push(last);
  return padded;
}

export interface SQLiteAdapterOptions extends AdapterTtlOptions {
  db: Database.Database;
  tableName?: string;
  namespace?: string;
  /**
   * Milliseconds a blocked write waits for a competing writer before failing
   * with SQLITE_BUSY. Defaults to 5000; 0 means no wait — a concurrent writer
   * fails immediately. Always applied to the connection, replacing any
   * timeout it was opened with. Only relevant when several connections or
   * processes share the database file.
   */
  busyTimeoutMs?: number;
}

export class SQLiteAdapter extends BaseCacheAdapter {
  readonly name = 'sqlite';
  private readonly db: Database.Database;
  private readonly tableName: string;
  private readonly namespace: string;

  private readonly stmtGet: Database.Statement;
  private readonly stmtSet: Database.Statement;
  private readonly stmtDel: Database.Statement;
  private readonly stmtDelExpired: Database.Statement;
  private readonly stmtDelCorrupt: Database.Statement;
  private readonly stmtClear: Database.Statement;
  private readonly stmtHas: Database.Statement;
  private readonly stmtGetTtl: Database.Statement;
  private readonly stmtKeys: Database.Statement;
  private readonly stmtFlushAll: Database.Statement;
  private readonly stmtPurge: Database.Statement;
  // Batch statements keyed by placeholder count; see placeholderBucket().
  private readonly stmtMget = new Map<number, Database.Statement>();
  private readonly stmtMdel = new Map<number, Database.Statement>();

  private static validateTableName(name: string): void {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
      throw new Error(
        `Invalid table name "${name}": must contain only alphanumeric characters and underscores, and start with a letter or underscore.`,
      );
    }
  }

  constructor(options: SQLiteAdapterOptions) {
    super(options);
    this.db = options.db;
    this.tableName = options.tableName ?? 'ziggurat_cache';
    SQLiteAdapter.validateTableName(this.tableName);
    this.namespace = options.namespace ?? '';

    // Enable WAL mode for better concurrent read performance
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    // Without this a write that collides with another connection's write
    // throws SQLITE_BUSY immediately instead of waiting its turn.
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`busyTimeoutMs must be a finite number >= 0, got ${String(busyTimeoutMs)}`);
    }
    this.db.pragma(`busy_timeout = ${String(Math.ceil(busyTimeoutMs))}`);

    // Create table and index if not exists
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (namespace, key)
      )
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_${this.tableName}_expires
      ON ${this.tableName} (expires_at)
      WHERE expires_at IS NOT NULL
    `);

    // Prepare statements
    this.stmtGet = this.db.prepare(
      `SELECT value, expires_at FROM ${this.tableName} WHERE namespace = ? AND key = ?`,
    );
    this.stmtSet = this.db.prepare(
      `INSERT OR REPLACE INTO ${this.tableName} (namespace, key, value, expires_at) VALUES (?, ?, ?, ?)`,
    );
    this.stmtDel = this.db.prepare(`DELETE FROM ${this.tableName} WHERE namespace = ? AND key = ?`);
    // Cleanup-on-read deletes are conditional on the row still being the one
    // that was read, so a writer that refreshed the key in between is not
    // clobbered. (Safe here in a way it is not for Redis/Memcached: these
    // rows are always inside this adapter's own namespace and table.)
    this.stmtDelExpired = this.db.prepare(
      `DELETE FROM ${this.tableName} WHERE namespace = ? AND key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
    );
    this.stmtDelCorrupt = this.db.prepare(
      `DELETE FROM ${this.tableName} WHERE namespace = ? AND key = ? AND value = ?`,
    );
    this.stmtClear = this.db.prepare(`DELETE FROM ${this.tableName} WHERE namespace = ?`);
    // has(), getTtl() and keys() skip rows whose value is not valid JSON, so
    // they agree with get(), which reports such a row as a miss (and deletes it).
    this.stmtHas = this.db.prepare(
      `SELECT 1 FROM ${this.tableName} WHERE namespace = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?) AND json_valid(value)`,
    );
    this.stmtGetTtl = this.db.prepare(
      `SELECT expires_at FROM ${this.tableName} WHERE namespace = ? AND key = ? AND json_valid(value)`,
    );
    this.stmtKeys = this.db.prepare(
      `SELECT key FROM ${this.tableName} WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?) AND json_valid(value)`,
    );
    this.stmtFlushAll = this.db.prepare(`DELETE FROM ${this.tableName}`);
    this.stmtPurge = this.db.prepare(
      `DELETE FROM ${this.tableName} WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
    );
  }

  private batchStatement(
    cache: Map<number, Database.Statement>,
    size: number,
    sql: (placeholders: string) => string,
  ): Database.Statement {
    let stmt = cache.get(size);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql(Array.from({ length: size }, () => '?').join(',')));
      cache.set(size, stmt);
    }
    return stmt;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const row = this.stmtGet.get(this.namespace, key) as
      | { value: string; expires_at: number | null }
      | undefined;
    if (!row) return null;

    if (row.expires_at !== null && Date.now() >= row.expires_at) {
      this.stmtDelExpired.run(this.namespace, key, Date.now());
      return null;
    }

    let parsed: T;
    try {
      parsed = parseCachedJson(row.value) as T;
    } catch {
      // Corrupt/legacy payload — drop this exact row and report a miss.
      this.stmtDelCorrupt.run(this.namespace, key, row.value);
      return null;
    }
    return { value: parsed, expiresAt: row.expires_at };
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters, typescript/require-await -- public generic API with an async body over a synchronous backend
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    // undefined is never stored. Treat it as a no-op so every adapter agrees
    // on what set(key, undefined) means.
    if (value === undefined) return;
    const effectiveTtl = this.resolveTtl(ttlMs);
    // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
    if (effectiveTtl !== undefined && effectiveTtl <= 0) {
      this.stmtDel.run(this.namespace, key);
      return;
    }
    const expiresAt = effectiveTtl !== undefined ? Date.now() + effectiveTtl : null;
    const serialized = stringifyOrUndefined(value);
    if (serialized === undefined) return;
    this.stmtSet.run(this.namespace, key, serialized, expiresAt);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async delete(key: string): Promise<void> {
    this.stmtDel.run(this.namespace, key);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async clear(): Promise<void> {
    this.stmtClear.run(this.namespace);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async has(key: string): Promise<boolean> {
    const row = this.stmtHas.get(this.namespace, key, Date.now());
    return row !== undefined;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async getTtl(key: string): Promise<TtlResult> {
    const row = this.stmtGetTtl.get(this.namespace, key) as
      | { expires_at: number | null }
      | undefined;
    if (!row) return { kind: 'missing' };

    if (row.expires_at === null) return { kind: 'permanent' };

    const remaining = row.expires_at - Date.now();
    if (remaining <= 0) {
      // Clean up expired entry (only if it is still expired — see stmtDelExpired)
      this.stmtDelExpired.run(this.namespace, key, Date.now());
      return { kind: 'missing' };
    }

    return { kind: 'expiring', ttlMs: remaining };
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async keys(): Promise<string[]> {
    const rows = this.stmtKeys.all(this.namespace, Date.now()) as Array<{
      key: string;
    }>;
    return rows.map((r) => r.key);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>> {
    if (keys.length === 0) return new Map();

    const now = Date.now();
    const result = new Map<string, CacheEntry<T>>();
    const corruptRows: Array<{ key: string; value: string }> = [];
    for (const batch of chunk(keys, MAX_BATCH_PARAMS)) {
      const size = placeholderBucket(batch.length);
      const stmt = this.batchStatement(
        this.stmtMget,
        size,
        (placeholders) =>
          `SELECT key, value, expires_at FROM ${this.tableName}
         WHERE namespace = ? AND key IN (${placeholders})
         AND (expires_at IS NULL OR expires_at > ?)`,
      );
      const rows = stmt.all(this.namespace, ...padBatch(batch, size), now) as Array<{
        key: string;
        value: string;
        expires_at: number | null;
      }>;
      for (const row of rows) {
        let parsed: T;
        try {
          parsed = parseCachedJson(row.value) as T;
        } catch {
          corruptRows.push({ key: row.key, value: row.value });
          continue;
        }
        result.set(row.key, { value: parsed, expiresAt: row.expires_at });
      }
    }
    if (corruptRows.length > 0) {
      // Delete row-by-row on the exact value read, so a writer that replaced
      // the corrupt payload with a good one in the meantime survives.
      const deleteCorrupt = this.db.transaction((rows: Array<{ key: string; value: string }>) => {
        for (const row of rows) {
          this.stmtDelCorrupt.run(this.namespace, row.key, row.value);
        }
      });
      deleteCorrupt(corruptRows);
    }
    return result;
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async mset<T>(entries: readonly CacheSetEntry<T>[]): Promise<void> {
    if (entries.length === 0) return;

    const insertMany = this.db.transaction((items: readonly CacheSetEntry<T>[]) => {
      for (const entry of items) {
        // undefined is never stored — see set().
        if (entry.value === undefined) continue;
        const effectiveTtl = this.resolveTtl(entry.ttlMs);
        // ttlMs <= 0 means already expired: remove any existing value rather than leave it readable
        if (effectiveTtl !== undefined && effectiveTtl <= 0) {
          this.stmtDel.run(this.namespace, entry.key);
          continue;
        }
        const expiresAt = effectiveTtl !== undefined ? Date.now() + effectiveTtl : null;
        // Skipped, not thrown: one such entry must not roll back the batch.
        const serialized = stringifyOrUndefined(entry.value);
        if (serialized === undefined) continue;
        this.stmtSet.run(this.namespace, entry.key, serialized, expiresAt);
      }
    });
    insertMany(entries);
  }

  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async mdel(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;

    const deleteMany = this.db.transaction((batches: string[][]) => {
      for (const batch of batches) {
        const size = placeholderBucket(batch.length);
        const stmt = this.batchStatement(
          this.stmtMdel,
          size,
          (placeholders) =>
            `DELETE FROM ${this.tableName} WHERE namespace = ? AND key IN (${placeholders})`,
        );
        stmt.run(this.namespace, ...padBatch(batch, size));
      }
    });
    deleteMany(chunk(keys, MAX_BATCH_PARAMS));
  }

  /**
   * Delete ALL rows in the cache table across EVERY namespace. Unlike
   * clear() (which is scoped to this adapter's namespace), flushAll()
   * wipes the whole table — use clear() for a per-namespace reset.
   */
  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async flushAll(): Promise<void> {
    this.stmtFlushAll.run();
  }

  /**
   * Delete all expired rows for this adapter's namespace and return the
   * number of rows removed. Expired rows are otherwise only cleaned up
   * lazily on access — call this periodically in long-running processes.
   */
  // oxlint-disable-next-line typescript/require-await -- async on purpose: a synchronous body still returns a promise, and a throw becomes a rejection, as the async CacheAdapter contract expects
  async purgeExpired(): Promise<number> {
    const result = this.stmtPurge.run(this.namespace, Date.now());
    return result.changes;
  }
}
