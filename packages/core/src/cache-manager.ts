import { AsyncLocalStorage } from 'node:async_hooks';
import { TypedEventEmitter } from './event-emitter.js';
import type {
  CacheAdapter,
  CacheCloseOptions,
  CacheEntry,
  CacheErrorEvent,
  CacheEventMap,
  CacheManagerOptions,
  CacheSetEntry,
  StampedeConfig,
  TtlResult,
} from './types.js';
import type { Listener } from './event-emitter.js';

/**
 * One wrap() in progress for a key. A mutation of the key marks it
 * invalidated: its callers still receive the computed value, but the value is
 * not written back over the newer mutation, and later callers do not join it.
 */
interface WrapOperation {
  promise: Promise<unknown>;
  invalidated: boolean;
  settled: boolean;
  readonly startedAt: number;
  /** Operations this one's factory has asked for, directly or in nested calls. */
  readonly waitsOn: Set<WrapOperation>;
}

/**
 * The operation whose factory is running in the current async context. Shared
 * by every manager, so a cycle that passes through several is still found.
 */
const currentOperation = new AsyncLocalStorage<WrapOperation>();

/** Whether `from` is, or is transitively waiting for, `target`. */
function waitsFor(from: WrapOperation, target: WrapOperation): boolean {
  const seen = new Set<WrapOperation>();
  const queue = [from];
  for (let op = queue.pop(); op !== undefined; op = queue.pop()) {
    if (op === target) return true;
    if (seen.has(op) || op.settled) continue;
    seen.add(op);
    queue.push(...op.waitsOn);
  }
  return false;
}

/** The keys mutated while one multi-layer read was in progress. */
type ReadFence = Set<string>;

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_JOINED_KEYS = 10;

/** One readable label for a batch, bounded however large the batch is. */
function joinKeys(keys: readonly string[]): string {
  if (keys.length <= MAX_JOINED_KEYS) return keys.join(',');
  const more = String(keys.length - MAX_JOINED_KEYS);
  return `${keys.slice(0, MAX_JOINED_KEYS).join(',')} (+${more} more)`;
}

/**
 * A bad ttlMs is the caller's mistake, not a layer failure. Left to the
 * adapters it would be reported as one, and silently disable caching.
 */
function assertValidTtl(ttlMs: number | undefined): void {
  if (ttlMs !== undefined && !Number.isFinite(ttlMs)) {
    throw new TypeError(
      `ttlMs must be a finite number of milliseconds (received ${String(ttlMs)}).`,
    );
  }
}

export class CacheManager {
  private readonly layers: CacheAdapter[];
  private readonly namespace?: string;
  private readonly coalesce: boolean;
  private readonly maxJoinAgeMs: number;
  private readonly syncBackfill: boolean;
  private readonly strictWrites: boolean | 'all';
  private readonly wrapWrites: 'await' | 'background';
  // Every wrap() in progress, per key — tracked with coalescing disabled too,
  // so mutations can fence all of them. Oldest first: later callers join the
  // last one. With coalescing enabled there is more than one only once an
  // operation has outlived maxJoinAgeMs.
  private readonly inFlightWraps = new Map<string, Set<WrapOperation>>();
  // Reads that have gone past the first layer, per key: they may backfill, so
  // a mutation has to fence them.
  private readonly inFlightReads = new Map<string, Set<ReadFence>>();
  /** Mutations still being applied to the layers, counted per key. */
  private readonly pendingMutations = new Map<string, number>();
  /** Backfills and backgrounded wrap() writes, which close() waits for. */
  private readonly backgroundWork = new Set<Promise<unknown>>();
  private readonly events: TypedEventEmitter<CacheEventMap>;

  constructor(options: CacheManagerOptions) {
    if (options.layers.length === 0) {
      throw new Error('CacheManager requires at least one layer');
    }
    this.layers = [...options.layers];
    this.namespace = options.namespace;
    this.syncBackfill = options.syncBackfill ?? false;
    this.strictWrites = options.strictWrites ?? false;
    this.wrapWrites = options.wrapWrites ?? 'await';
    this.coalesce = options.stampede?.coalesce ?? true;
    this.maxJoinAgeMs = CacheManager.resolveMaxJoinAge(options.stampede);
    this.events = options.events ?? new TypedEventEmitter<CacheEventMap>();
  }

  private static resolveMaxJoinAge(config: StampedeConfig | undefined): number {
    const maxJoinAgeMs = config?.maxJoinAgeMs;
    if (maxJoinAgeMs === undefined) return Number.POSITIVE_INFINITY;
    if (!Number.isFinite(maxJoinAgeMs) || maxJoinAgeMs <= 0) {
      throw new Error(
        `stampede.maxJoinAgeMs must be a finite, positive number of milliseconds (received ${String(maxJoinAgeMs)}).`,
      );
    }
    return maxJoinAgeMs;
  }

  on<K extends keyof CacheEventMap>(event: K, listener: Listener<CacheEventMap[K]>): () => void {
    return this.events.on(event, listener);
  }

  getLayers(): readonly CacheAdapter[] {
    return [...this.layers];
  }

  /**
   * Wait for background writes and backfills to finish (up to
   * drainTimeoutMs), then dispose every layer whose adapter implements
   * dispose(), releasing what the library started (such as MemoryAdapter's
   * expiry timer). Clients the caller passed to an adapter stay open: close
   * them after this resolves. Every layer is attempted; if any fail, this
   * rejects with an AggregateError of their errors afterwards.
   */
  async close(options: CacheCloseOptions = {}): Promise<void> {
    await this.drain(options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
    const results = await Promise.allSettled(
      this.layers.map(async (layer) => {
        await layer.dispose?.();
      }),
    );
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((f) => f.reason as unknown),
        `${String(failures.length)} of ${String(this.layers.length)} layer(s) failed to dispose`,
      );
    }
  }

  private async drain(timeoutMs: number): Promise<void> {
    if (this.backgroundWork.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled(this.backgroundWork), timeout]);
    clearTimeout(timer);
  }

  /** Remember work nobody may be awaiting. It must never reject. */
  private track(work: Promise<unknown>): void {
    this.backgroundWork.add(work);
    void work.then(() => this.backgroundWork.delete(work));
  }

  /**
   * Run one write on several layers. The async callback turns a synchronous
   * throw from a layer into a rejection, so it cannot abort the others.
   */
  private static settleLayers(
    layers: readonly CacheAdapter[],
    write: (layer: CacheAdapter) => Promise<void>,
  ): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled(
      layers.map(async (layer) => {
        await write(layer);
      }),
    );
  }

  private static anyFulfilled(results: readonly PromiseSettledResult<unknown>[]): boolean {
    return results.some((r) => r.status === 'fulfilled');
  }

  private namespacedKey(key: string): string {
    return this.namespace ? `${this.namespace}:${key}` : key;
  }

  /**
   * TTL for a copy backfilled into `layer`: that layer's own defaultTtlMs
   * when it declares one, capped by the source entry's remaining lifetime so
   * a backfilled copy never outlives the entry it came from. A permanent
   * source entry passes no explicit TTL, leaving the target free to apply its
   * own policy. Layers that expose no ttlPolicy (custom adapters not built on
   * BaseCacheAdapter) receive the remaining lifetime unchanged.
   *
   * The remaining lifetime comes from the entry's recorded `expiresAt`, which
   * a shared store's other writers control (and a writer with a fast clock
   * skews). When the source layer declares a maxTtlMs, no entry it stored can
   * legitimately outlive that, so the claim is capped there too.
   */
  private backfillTtlMs(
    layer: CacheAdapter,
    expiresAt: number | null,
    source: CacheAdapter,
  ): number | undefined {
    if (expiresAt === null) return undefined;
    let remainingMs = Math.max(0, expiresAt - Date.now());
    const sourceMaxMs = source.ttlPolicy?.maxTtlMs;
    if (sourceMaxMs !== undefined) {
      remainingMs = Math.min(remainingMs, sourceMaxMs);
    }
    const layerDefaultMs = layer.ttlPolicy?.defaultTtlMs;
    return layerDefaultMs === undefined ? remainingMs : Math.min(remainingMs, layerDefaultMs);
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const nsKey = this.namespacedKey(key);
    const shouldEmit =
      this.events.hasListeners('hit') ||
      this.events.hasListeners('miss') ||
      this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;
    let fence: ReadFence | undefined;

    try {
      for (let i = 0; i < this.layers.length; i++) {
        // Only a read past the first layer can backfill, so an L1 hit skips this.
        if (i === 1) fence = this.beginRead([key]);
        let entry: CacheEntry<T> | null;
        try {
          entry = await this.layers[i].get<T>(nsKey);
        } catch (error) {
          if (shouldEmit) {
            this.events.emit('error', {
              key,
              namespace: this.namespace,
              operation: 'get',
              layerName: this.layers[i].name,
              layerIndex: i,
              error,
            });
          }
          continue;
        }

        if (entry !== null) {
          if (shouldEmit) {
            this.events.emit('hit', {
              key,
              namespace: this.namespace,
              layerName: this.layers[i].name,
              layerIndex: i,
              durationMs: performance.now() - start,
            });
          }
          // A value read across a mutation may predate it: return it, but
          // do not copy it over the newer state.
          if (fence !== undefined && !fence.has(key)) {
            const source = this.layers[i];
            const backfill = this.backfill(i, [key], undefined, (layer) =>
              layer.set(nsKey, entry.value, this.backfillTtlMs(layer, entry.expiresAt, source)),
            );
            if (this.syncBackfill) {
              await backfill;
            }
          }
          return entry;
        }
      }
    } finally {
      if (fence !== undefined) this.endRead([key], fence);
    }

    if (shouldEmit) {
      this.events.emit('miss', {
        key,
        namespace: this.namespace,
        durationMs: performance.now() - start,
      });
    }
    return null;
  }

  /**
   * Copy entries found in layer `sourceIndex` into every layer above it. The
   * writes are sent before this returns; the promise settles, and never
   * rejects, once they have finished and their events are emitted.
   */
  private backfill(
    sourceIndex: number,
    keys: readonly string[],
    batchKeys: readonly string[] | undefined,
    write: (layer: CacheAdapter) => Promise<void>,
  ): Promise<void> {
    const source = this.layers[sourceIndex];
    // results[] lines up with this.layers[], as emitWriteErrors() expects.
    const targets = this.layers.slice(0, sourceIndex);
    const work = CacheManager.settleLayers(targets, write).then((results) => {
      this.emitWriteErrors(results, batchKeys ?? keys[0], 'backfill');
      const targetLayerNames = targets
        .filter((_, i) => results[i].status === 'fulfilled')
        .map((layer) => layer.name);
      if (targetLayerNames.length === 0 || !this.events.hasListeners('backfill')) return;
      for (const key of keys) {
        this.events.emit('backfill', {
          key,
          namespace: this.namespace,
          sourceLayerName: source.name,
          sourceLayerIndex: sourceIndex,
          targetLayerNames: [...targetLayerNames],
        });
      }
    });
    this.track(work);
    return work;
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- forwards value to the generic CacheAdapter.set<T>()
  private async setLayers<T>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<PromiseSettledResult<void>[]> {
    // Every adapter ignores undefined; nothing is stored, so nothing is reported.
    if (value === undefined) return [];
    const nsKey = this.namespacedKey(key);
    const shouldEmit = this.events.hasListeners('set') || this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;
    const results = await CacheManager.settleLayers(this.layers, (layer) =>
      layer.set(nsKey, value, ttlMs),
    );
    if (shouldEmit) {
      this.emitWriteErrors(results, key, 'set');
    }
    // A write every layer rejected is reported only as `error` events, so
    // `set` counts (and the otel metrics built on them) track real writes.
    if (shouldEmit && CacheManager.anyFulfilled(results)) {
      this.events.emit('set', {
        key,
        namespace: this.namespace,
        ttlMs,
        durationMs: performance.now() - start,
      });
    }
    return results;
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- public generic API: T types the value the caller stores
  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    assertValidTtl(ttlMs);
    if (value === undefined) return;
    const endMutation = this.beginMutation([key]);
    const results = await this.setLayers(key, value, ttlMs);
    endMutation();
    this.assertWritesSucceeded(results, 'set');
  }

  async delete(key: string): Promise<void> {
    const endMutation = this.beginMutation([key]);
    const nsKey = this.namespacedKey(key);
    const shouldEmit = this.events.hasListeners('delete') || this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;

    const results = await CacheManager.settleLayers(this.layers, (layer) => layer.delete(nsKey));
    endMutation();

    if (shouldEmit) {
      this.emitWriteErrors(results, key, 'delete');
    }
    if (shouldEmit && CacheManager.anyFulfilled(results)) {
      this.events.emit('delete', {
        key,
        namespace: this.namespace,
        durationMs: performance.now() - start,
      });
    }
    this.assertWritesSucceeded(results, 'delete');
  }

  /**
   * Returns the cached value for `key`, or calls `factory` to compute it.
   * The computed value is always returned even if caching it fails — write
   * errors surface via "error" events regardless of `strictWrites`.
   *
   * With coalescing enabled, the whole lookup/compute/write operation is
   * shared per key: a caller arriving while one is in progress joins it
   * rather than starting its own lookup. A set/delete/mset/mdel of the key
   * detaches in-progress operations, which then skip their cache write.
   *
   * A factory may call wrap() again, for any key. When joining the operation
   * in progress would make it wait for itself (the same key, or a cycle
   * between keys), the nested factory runs directly instead.
   */
  async wrap<T>(key: string, factory: () => Promise<T>, ttlMs?: number): Promise<T> {
    assertValidTtl(ttlMs);
    const active = currentOperation.getStore();
    // Work a factory left running keeps its async context, but no longer
    // holds anything up once that operation has settled.
    const parent = active?.settled === false ? active : undefined;

    const joinable = this.coalesce ? this.newestJoinable(key) : undefined;
    if (joinable !== undefined) {
      if (parent !== undefined) {
        if (waitsFor(joinable, parent)) return factory();
        parent.waitsOn.add(joinable);
      }
      if (this.events.hasListeners('wrap:coalesce')) {
        this.events.emit('wrap:coalesce', {
          key,
          namespace: this.namespace,
        });
      }
      return joinable.promise as Promise<T>;
    }

    const op: WrapOperation = {
      promise: Promise.resolve(),
      invalidated: false,
      settled: false,
      startedAt: performance.now(),
      waitsOn: new Set(),
    };
    parent?.waitsOn.add(op);
    const promise = this.runWrap(key, factory, ttlMs, op);
    op.promise = promise;
    // Registered before runWrap() resumes from its first await, so no caller
    // can slip past, and removed only after it settles — even when the
    // factory throws synchronously.
    let registered = this.inFlightWraps.get(key);
    if (registered === undefined) {
      registered = new Set();
      this.inFlightWraps.set(key, registered);
    }
    registered.add(op);
    const settle = (): void => {
      op.settled = true;
      op.waitsOn.clear();
      const current = this.inFlightWraps.get(key);
      if (current?.delete(op) && current.size === 0) {
        this.inFlightWraps.delete(key);
      }
    };
    // settle never throws, so the derived promise never rejects.
    void promise.then(settle, settle);
    return promise;
  }

  /** The operation a new caller should join: the latest, unless it is too old. */
  private newestJoinable(key: string): WrapOperation | undefined {
    const newest = [...(this.inFlightWraps.get(key) ?? [])].at(-1);
    if (newest === undefined || performance.now() - newest.startedAt >= this.maxJoinAgeMs) {
      return undefined;
    }
    return newest;
  }

  private async runWrap<T>(
    key: string,
    factory: () => Promise<T>,
    ttlMs: number | undefined,
    op: WrapOperation,
  ): Promise<T> {
    const shouldEmit =
      this.events.hasListeners('wrap:hit') || this.events.hasListeners('wrap:miss');
    const start = shouldEmit ? performance.now() : 0;

    const cachedEntry = await this.get<T>(key);
    if (cachedEntry !== null) {
      if (shouldEmit) {
        this.events.emit('wrap:hit', {
          key,
          namespace: this.namespace,
          durationMs: performance.now() - start,
        });
      }
      return cachedEntry.value;
    }

    const factoryStart = shouldEmit ? performance.now() : 0;
    const value = await currentOperation.run(op, factory);
    const factoryDurationMs = shouldEmit ? performance.now() - factoryStart : 0;
    if (!op.invalidated) {
      const writes = this.setLayers(key, value, ttlMs);
      // setLayers() collects results with allSettled and never rejects, so
      // the backgrounded promise cannot surface as an unhandled rejection.
      if (this.wrapWrites === 'await') {
        await writes;
      } else {
        this.track(writes);
      }
    }
    // Emitted once the caller's wait is over, so durationMs is the latency
    // the caller saw — including awaited writes, excluding background ones.
    if (shouldEmit) {
      this.events.emit('wrap:miss', {
        key,
        namespace: this.namespace,
        durationMs: performance.now() - start,
        factoryDurationMs,
      });
    }
    return value;
  }

  async del(key: string): Promise<void> {
    return this.delete(key);
  }

  async mget<T>(keys: readonly string[]): Promise<Map<string, CacheEntry<T>>> {
    if (keys.length === 0) return new Map();

    const shouldEmit = this.events.hasListeners('mget') || this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;

    // Deduplicate first: the result Map collapses repeated keys anyway, so
    // counting them individually would inflate missCount in the mget event.
    const uniqueKeys = [...new Set(keys)];
    const nsKeys = uniqueKeys.map((k) => this.namespacedKey(k));
    const keyMap = new Map(uniqueKeys.map((k, i) => [nsKeys[i], k]));
    const result = new Map<string, CacheEntry<T>>();
    const remaining = new Set(nsKeys);
    let fence: ReadFence | undefined;

    try {
      for (let i = 0; i < this.layers.length; i++) {
        if (remaining.size === 0) break;
        // See get(): only reads past the first layer can backfill.
        if (i === 1) fence = this.beginRead(uniqueKeys);

        let layerResult: Map<string, CacheEntry<T>>;
        try {
          layerResult = await this.layers[i].mget<T>([...remaining]);
        } catch (error) {
          if (shouldEmit) {
            this.events.emit('error', {
              key: joinKeys(uniqueKeys),
              keys: uniqueKeys,
              namespace: this.namespace,
              operation: 'mget',
              layerName: this.layers[i].name,
              layerIndex: i,
              error,
            });
          }
          continue;
        }

        const found: Array<{ key: string; nsKey: string; entry: CacheEntry<T> }> = [];
        for (const [nsKey, entry] of layerResult) {
          const key = keyMap.get(nsKey);
          if (key === undefined) continue;
          result.set(key, entry);
          remaining.delete(nsKey);
          if (fence !== undefined && !fence.has(key)) found.push({ key, nsKey, entry });
        }

        if (found.length > 0) {
          const source = this.layers[i];
          const foundKeys = found.map(({ key }) => key);
          const backfill = this.backfill(i, foundKeys, foundKeys, (layer) =>
            layer.mset(
              found.map(({ nsKey, entry }) => ({
                key: nsKey,
                value: entry.value,
                ttlMs: this.backfillTtlMs(layer, entry.expiresAt, source),
              })),
            ),
          );
          if (this.syncBackfill) {
            await backfill;
          }
        }
      }
    } finally {
      if (fence !== undefined) this.endRead(uniqueKeys, fence);
    }

    if (shouldEmit && this.events.hasListeners('mget')) {
      this.events.emit('mget', {
        keys: uniqueKeys,
        namespace: this.namespace,
        hitCount: result.size,
        missCount: uniqueKeys.length - result.size,
        durationMs: performance.now() - start,
      });
    }

    return result;
  }

  async mset<T>(allEntries: readonly CacheSetEntry<T>[]): Promise<void> {
    for (const { ttlMs } of allEntries) assertValidTtl(ttlMs);
    // undefined is never stored — see setLayers().
    const entries = allEntries.filter((e) => e.value !== undefined);
    if (entries.length === 0) return;
    const keys = entries.map((e) => e.key);
    const endMutation = this.beginMutation(keys);
    const shouldEmit = this.events.hasListeners('mset') || this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;

    const nsEntries = entries.map((e) => ({
      key: this.namespacedKey(e.key),
      value: e.value,
      ttlMs: e.ttlMs,
    }));
    const results = await CacheManager.settleLayers(this.layers, (layer) => layer.mset(nsEntries));
    endMutation();

    if (shouldEmit) {
      this.emitWriteErrors(results, keys, 'mset');
    }
    if (shouldEmit && CacheManager.anyFulfilled(results)) {
      this.events.emit('mset', {
        keyCount: entries.length,
        namespace: this.namespace,
        durationMs: performance.now() - start,
      });
    }
    this.assertWritesSucceeded(results, 'mset');
  }

  async mdel(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const endMutation = this.beginMutation(keys);
    const shouldEmit = this.events.hasListeners('mdel') || this.events.hasListeners('error');
    const start = shouldEmit ? performance.now() : 0;

    const nsKeys = keys.map((k) => this.namespacedKey(k));
    const results = await CacheManager.settleLayers(this.layers, (layer) => layer.mdel(nsKeys));
    endMutation();

    if (shouldEmit) {
      this.emitWriteErrors(results, keys, 'mdel');
    }
    if (shouldEmit && CacheManager.anyFulfilled(results)) {
      this.events.emit('mdel', {
        keyCount: keys.length,
        namespace: this.namespace,
        durationMs: performance.now() - start,
      });
    }
    this.assertWritesSucceeded(results, 'mdel');
  }

  async getTtl(key: string): Promise<TtlResult> {
    const nsKey = this.namespacedKey(key);
    for (let i = 0; i < this.layers.length; i++) {
      let ttlResult: TtlResult;
      try {
        ttlResult = await this.layers[i].getTtl(nsKey);
      } catch (error) {
        if (this.events.hasListeners('error')) {
          this.events.emit('error', {
            key,
            namespace: this.namespace,
            operation: 'getTtl',
            layerName: this.layers[i].name,
            layerIndex: i,
            error,
          });
        }
        continue;
      }
      if (ttlResult.kind !== 'missing') {
        return ttlResult;
      }
    }
    return { kind: 'missing' };
  }

  /**
   * Order a mutation against work in progress for its keys. Every in-flight
   * wrap() is detached, so it neither writes a value computed before the
   * mutation nor is joined by a later caller; every in-flight read is fenced,
   * so it does not backfill a value read before the mutation reached its layer.
   *
   * Called synchronously at the start of a mutation, before any await. Reads
   * that start before the returned function is called are fenced too.
   */
  private beginMutation(keys: readonly string[]): () => void {
    for (const key of keys) {
      for (const op of this.inFlightWraps.get(key) ?? []) op.invalidated = true;
      this.inFlightWraps.delete(key);
      for (const fence of this.inFlightReads.get(key) ?? []) fence.add(key);
      this.pendingMutations.set(key, (this.pendingMutations.get(key) ?? 0) + 1);
    }
    return () => {
      for (const key of keys) {
        const left = (this.pendingMutations.get(key) ?? 1) - 1;
        if (left === 0) this.pendingMutations.delete(key);
        else this.pendingMutations.set(key, left);
      }
    };
  }

  private beginRead(keys: readonly string[]): ReadFence {
    const fence: ReadFence = new Set();
    for (const key of keys) {
      if (this.pendingMutations.has(key)) fence.add(key);
      const readers = this.inFlightReads.get(key);
      if (readers === undefined) this.inFlightReads.set(key, new Set([fence]));
      else readers.add(fence);
    }
    return fence;
  }

  private endRead(keys: readonly string[], fence: ReadFence): void {
    for (const key of keys) {
      const readers = this.inFlightReads.get(key);
      if (readers?.delete(fence) && readers.size === 0) this.inFlightReads.delete(key);
    }
  }

  private emitWriteErrors(
    results: PromiseSettledResult<void>[],
    keyOrKeys: string | readonly string[],
    operation: CacheErrorEvent['operation'],
  ): void {
    if (!this.events.hasListeners('error')) return;
    if (!results.some((r) => r.status === 'rejected')) return;
    const target =
      typeof keyOrKeys === 'string'
        ? { key: keyOrKeys }
        : { key: joinKeys(keyOrKeys), keys: keyOrKeys };
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'rejected') {
        this.events.emit('error', {
          ...target,
          namespace: this.namespace,
          operation,
          layerName: this.layers[i].name,
          layerIndex: i,
          error: r.reason,
        });
      }
    }
  }

  // Intentionally unconditional — throws regardless of whether an "error" listener
  // is registered. That is the point of strictWrites; contrast with emitWriteErrors,
  // which is a no-op when there are no listeners.
  private assertWritesSucceeded(
    results: PromiseSettledResult<void>[],
    operation: CacheErrorEvent['operation'],
  ): void {
    if (this.strictWrites === false || results.length === 0) return;
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    const allFailed = failures.length === results.length;
    if (allFailed || (this.strictWrites === 'all' && failures.length > 0)) {
      const count = allFailed ? 'All' : `${String(failures.length)} of`;
      throw new AggregateError(
        failures.map((f) => f.reason as unknown),
        `${count} ${String(results.length)} cache layer(s) failed during ${operation}`,
      );
    }
  }

  async has(key: string): Promise<boolean> {
    const nsKey = this.namespacedKey(key);
    for (let i = 0; i < this.layers.length; i++) {
      try {
        if (await this.layers[i].has(nsKey)) return true;
      } catch (error) {
        if (this.events.hasListeners('error')) {
          this.events.emit('error', {
            key,
            namespace: this.namespace,
            operation: 'has',
            layerName: this.layers[i].name,
            layerIndex: i,
            error,
          });
        }
        continue;
      }
    }
    return false;
  }
}
