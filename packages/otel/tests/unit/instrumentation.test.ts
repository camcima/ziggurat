import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  AggregationTemporality,
  MeterProvider,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { metrics } from '@opentelemetry/api';
import { CacheManager, MemoryAdapter, BaseCacheAdapter } from '@ziggurat-cache/core';
import type { CacheEntry } from '@ziggurat-cache/core';
import { instrumentCacheManager } from '../../src/instrumentation.js';

describe('instrumentCacheManager', () => {
  let exporter: InMemoryMetricExporter;
  let reader: PeriodicExportingMetricReader;
  let meterProvider: MeterProvider;

  beforeEach(() => {
    exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 100,
    });
    meterProvider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(meterProvider);
  });

  afterEach(async () => {
    metrics.disable();
    await reader.shutdown();
    await meterProvider.shutdown();
  });

  async function collectMetrics() {
    await reader.forceFlush();
    return exporter.getMetrics();
  }

  function findMetric(
    resourceMetrics: ReturnType<InMemoryMetricExporter['getMetrics']>,
    name: string,
  ) {
    for (const rm of resourceMetrics) {
      for (const sm of rm.scopeMetrics) {
        for (const m of sm.metrics) {
          if (m.descriptor.name === name) {
            return m;
          }
        }
      }
    }
    return undefined;
  }

  it('records metrics when the MeterProvider is registered after instrumentation', async () => {
    // e.g. instrumentCacheManager() at module top level, imported before the
    // entry point starts the OTel SDK. The metrics API has no proxy provider,
    // so instruments created before registration would stay no-ops.
    metrics.disable();
    const manager = new CacheManager({ layers: [new MemoryAdapter()] });
    const cleanup = instrumentCacheManager(manager);
    metrics.setGlobalMeterProvider(meterProvider);

    await manager.set('key1', 'value1');
    await manager.get('key1');

    const collected = await collectMetrics();
    const hitPoint = findMetric(collected, 'ziggurat.cache.hit')?.dataPoints.find(
      (dp) => dp.attributes['cache.operation'] === 'get',
    );
    expect(hitPoint?.value).toBe(1);
    cleanup();
  });

  it('should record hit counter on cache hit', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');
    await manager.get('key1');

    const collected = await collectMetrics();
    const hitMetric = findMetric(collected, 'ziggurat.cache.hit');
    expect(hitMetric).toBeDefined();
    expect(hitMetric!.dataPoints.length).toBeGreaterThan(0);
    const getHitPoint = hitMetric!.dataPoints.find(
      (dp) => dp.attributes['cache.operation'] === 'get',
    );
    expect(getHitPoint).toBeDefined();
    expect(getHitPoint!.value).toBe(1);

    cleanup();
  });

  it('should record miss counter on cache miss', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.get('nonexistent');

    const collected = await collectMetrics();
    const missMetric = findMetric(collected, 'ziggurat.cache.miss');
    expect(missMetric).toBeDefined();
    expect(missMetric!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should record set counter', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');

    const collected = await collectMetrics();
    const setMetric = findMetric(collected, 'ziggurat.cache.set');
    expect(setMetric).toBeDefined();
    expect(setMetric!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should record delete counter', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');
    await manager.delete('key1');

    const collected = await collectMetrics();
    const deleteMetric = findMetric(collected, 'ziggurat.cache.delete');
    expect(deleteMetric).toBeDefined();
    expect(deleteMetric!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should record wrap.hit and wrap.miss counters', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    // First wrap: miss (factory called)
    await manager.wrap('key1', async () => 'value1');
    // Second wrap: hit (cached)
    await manager.wrap('key1', async () => 'value2');

    const collected = await collectMetrics();
    const wrapMiss = findMetric(collected, 'ziggurat.cache.wrap.miss');
    const wrapHit = findMetric(collected, 'ziggurat.cache.wrap.hit');
    expect(wrapMiss).toBeDefined();
    expect(wrapMiss!.dataPoints[0].value).toBe(1);
    expect(wrapHit).toBeDefined();
    expect(wrapHit!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should record duration histogram', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');
    await manager.get('key1');

    const collected = await collectMetrics();
    const duration = findMetric(collected, 'ziggurat.cache.duration');
    expect(duration).toBeDefined();
    expect(duration!.dataPoints.length).toBeGreaterThan(0);

    cleanup();
  });

  it('should record factory duration histogram on wrap miss', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.wrap('key1', async () => 'value1');

    const collected = await collectMetrics();
    const factoryDuration = findMetric(collected, 'ziggurat.cache.wrap.factory_duration');
    expect(factoryDuration).toBeDefined();
    expect(factoryDuration!.dataPoints.length).toBeGreaterThan(0);

    cleanup();
  });

  it('should record backfill counter on L2 hit', async () => {
    const l1 = new MemoryAdapter();
    const l2 = new MemoryAdapter();
    const manager = new CacheManager({
      layers: [l1, l2],
      syncBackfill: true,
    });
    const cleanup = instrumentCacheManager(manager);

    await l2.set('key1', 'value1');
    await manager.get('key1');

    const collected = await collectMetrics();
    const backfill = findMetric(collected, 'ziggurat.cache.backfill');
    expect(backfill).toBeDefined();
    expect(backfill!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should stop recording after cleanup', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');
    await manager.get('key1');

    cleanup();

    // These operations should not be recorded
    await manager.set('key2', 'value2');
    await manager.get('key2');

    const collected = await collectMetrics();
    const hitMetric = findMetric(collected, 'ziggurat.cache.hit');
    // Should only have 1 hit (from before cleanup), not 2
    expect(hitMetric).toBeDefined();
    expect(hitMetric!.dataPoints[0].value).toBe(1);
  });

  it('should record error counter on write-path layer failure', async () => {
    const failing = new (class extends BaseCacheAdapter {
      readonly name = 'failing';
      async get<T>(): Promise<CacheEntry<T> | null> {
        throw new Error('get failed');
      }
      async set(): Promise<void> {
        throw new Error('set failed');
      }
      async delete(): Promise<void> {
        throw new Error('delete failed');
      }
      async clear(): Promise<void> {
        throw new Error('clear failed');
      }
    })();
    const healthy = new MemoryAdapter();
    const manager = new CacheManager({ layers: [failing, healthy] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('key1', 'value1');

    const collected = await collectMetrics();
    const errorMetric = findMetric(collected, 'ziggurat.cache.error');
    expect(errorMetric).toBeDefined();
    expect(errorMetric!.dataPoints.length).toBeGreaterThan(0);

    // Verify the error metric has the correct attributes
    const dp = errorMetric!.dataPoints[0];
    expect(dp.value).toBe(1);
    expect(dp.attributes['cache.layer']).toBe('failing');
    expect(dp.attributes['cache.operation']).toBe('set');

    cleanup();
  });

  it('should use custom meter name', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager, {
      meterName: 'my-app',
    });

    await manager.set('key1', 'value1');
    await manager.get('key1');

    const collected = await collectMetrics();
    // Verify metrics are recorded under the custom meter
    const hitMetric = findMetric(collected, 'ziggurat.cache.hit');
    expect(hitMetric).toBeDefined();

    cleanup();
  });

  it('should record mget operation count and accumulate hit/miss as values', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('k1', 'v1');
    await manager.mget(['k1', 'k2']); // 1 hit, 1 miss

    const collected = await collectMetrics();
    const mgetMetric = findMetric(collected, 'ziggurat.cache.mget');
    expect(mgetMetric).toBeDefined();
    expect(mgetMetric!.dataPoints[0].value).toBe(1);

    // hit/miss recorded as measurement VALUES (not high-cardinality labels)
    const hitMetric = findMetric(collected, 'ziggurat.cache.hit');
    const mgetHitPoint = hitMetric!.dataPoints.find(
      (dp) => dp.attributes['cache.operation'] === 'mget',
    );
    expect(mgetHitPoint?.value).toBe(1);
    const missMetric = findMetric(collected, 'ziggurat.cache.miss');
    const mgetMissPoint = missMetric!.dataPoints.find(
      (dp) => dp.attributes['cache.operation'] === 'mget',
    );
    expect(mgetMissPoint?.value).toBe(1);

    cleanup();
  });

  it('should record mset and mdel operation counts', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.mset([{ key: 'k1', value: 'v1' }]);
    await manager.mdel(['k1']);

    const collected = await collectMetrics();
    const msetMetric = findMetric(collected, 'ziggurat.cache.mset');
    const mdelMetric = findMetric(collected, 'ziggurat.cache.mdel');
    expect(msetMetric!.dataPoints[0].value).toBe(1);
    expect(mdelMetric!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should record wrap coalesce counter for concurrent wraps', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    const factory = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return 'v';
    };
    await Promise.all([manager.wrap('k', factory), manager.wrap('k', factory)]);

    const collected = await collectMetrics();
    const coalesceMetric = findMetric(collected, 'ziggurat.cache.wrap.coalesce');
    expect(coalesceMetric).toBeDefined();
    expect(coalesceMetric!.dataPoints[0].value).toBe(1);

    cleanup();
  });

  it('should use a custom meter name when provided', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager, {
      meterName: 'custom-meter',
    });

    await manager.set('k', 'v');
    await manager.get('k');

    const collected = await collectMetrics();
    expect(findMetric(collected, 'ziggurat.cache.hit')).toBeDefined();

    cleanup();
  });

  it('should not record miss values for an all-hit mget (and vice versa)', async () => {
    const adapter = new MemoryAdapter();
    const manager = new CacheManager({ layers: [adapter] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('k1', 'v1');
    await manager.mget(['k1']); // all-hit: missCount === 0 branch
    await manager.mget(['absent']); // all-miss: hitCount === 0 branch

    const collected = await collectMetrics();
    const missMetric = findMetric(collected, 'ziggurat.cache.miss');
    const mgetMissPoints = missMetric!.dataPoints.filter(
      (dp) => dp.attributes['cache.operation'] === 'mget',
    );
    // only the all-miss mget contributed a miss value
    expect(mgetMissPoints).toHaveLength(1);
    expect(mgetMissPoints[0].value).toBe(1);

    cleanup();
  });

  it("should tag metrics with the manager's namespace", async () => {
    const manager = new CacheManager({
      layers: [new MemoryAdapter()],
      namespace: 'users',
    });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('k1', 'v1');
    await manager.get('k1');

    const collected = await collectMetrics();
    for (const name of ['ziggurat.cache.hit', 'ziggurat.cache.set']) {
      const metric = findMetric(collected, name);
      expect(metric).toBeDefined();
      expect(metric!.dataPoints.every((dp) => dp.attributes['cache.namespace'] === 'users')).toBe(
        true,
      );
    }

    cleanup();
  });

  it('should omit the namespace attribute when the manager has none', async () => {
    const manager = new CacheManager({ layers: [new MemoryAdapter()] });
    const cleanup = instrumentCacheManager(manager);

    await manager.set('k1', 'v1');
    await manager.get('k1');

    const collected = await collectMetrics();
    const hitMetric = findMetric(collected, 'ziggurat.cache.hit');
    expect(hitMetric!.dataPoints.every((dp) => !('cache.namespace' in dp.attributes))).toBe(true);

    cleanup();
  });

  it('should keep two namespaced managers distinguishable on one meter', async () => {
    const users = new CacheManager({
      layers: [new MemoryAdapter()],
      namespace: 'users',
    });
    const products = new CacheManager({
      layers: [new MemoryAdapter()],
      namespace: 'products',
    });
    const cleanupUsers = instrumentCacheManager(users);
    const cleanupProducts = instrumentCacheManager(products);

    await users.get('absent');
    await products.get('absent');
    await products.get('absent');

    const collected = await collectMetrics();
    const missMetric = findMetric(collected, 'ziggurat.cache.miss');
    const byNamespace = (ns: string) =>
      missMetric!.dataPoints.find((dp) => dp.attributes['cache.namespace'] === ns);
    expect(byNamespace('users')!.value).toBe(1);
    expect(byNamespace('products')!.value).toBe(2);

    cleanupUsers();
    cleanupProducts();
  });

  it('tells apart layers that share a name', async () => {
    const l1 = new MemoryAdapter();
    const l2 = new MemoryAdapter();
    const manager = new CacheManager({ layers: [l1, l2], syncBackfill: true });
    const cleanup = instrumentCacheManager(manager);
    await l2.set('k', 1);
    await manager.get('k'); // hit in the second layer, backfills the first
    await manager.get('k'); // hit in the first
    l1.set = () => Promise.reject(new Error('down'));
    await manager.set('k', 2);

    const collected = await collectMetrics();
    const indexes = (name: string, attribute: string) =>
      findMetric(collected, name)
        ?.dataPoints.map((dp) => dp.attributes[attribute])
        .sort();
    expect(indexes('ziggurat.cache.hit', 'cache.layer_index')).toEqual([0, 1]);
    expect(indexes('ziggurat.cache.error', 'cache.layer_index')).toEqual([0]);
    expect(indexes('ziggurat.cache.backfill', 'cache.source_layer_index')).toEqual([1]);
    cleanup();
  });
});
