import { metrics, type Attributes, type Meter, type MeterProvider } from '@opentelemetry/api';
import type { CacheManager } from '@ziggurat-cache/core';

export interface InstrumentationOptions {
  meterName?: string;
}

/**
 * Merge the event's namespace into an attribute set so metrics from two
 * managers over the same meter stay distinguishable. Omitted entirely when
 * the manager has no namespace, rather than recorded as an empty string.
 */
function withNamespace(namespace: string | undefined, attributes: Attributes = {}): Attributes {
  return namespace === undefined ? attributes : { ...attributes, 'cache.namespace': namespace };
}

/**
 * The metrics API has no proxy provider: instruments created from the no-op
 * provider stay no-ops after an SDK registers. Building them per provider
 * lets instrumentCacheManager() run before the SDK starts.
 */
function createInstruments(meter: Meter) {
  const hitCounter = meter.createCounter('ziggurat.cache.hit', {
    description: 'Number of cache hits',
  });
  const missCounter = meter.createCounter('ziggurat.cache.miss', {
    description: 'Number of cache misses',
  });
  const setCounter = meter.createCounter('ziggurat.cache.set', {
    description: 'Number of cache set operations',
  });
  const deleteCounter = meter.createCounter('ziggurat.cache.delete', {
    description: 'Number of cache delete operations',
  });
  const errorCounter = meter.createCounter('ziggurat.cache.error', {
    description: 'Number of cache layer errors',
  });
  const backfillCounter = meter.createCounter('ziggurat.cache.backfill', {
    description: 'Number of cache backfill events',
  });
  const wrapHitCounter = meter.createCounter('ziggurat.cache.wrap.hit', {
    description: 'Number of wrap cache hits',
  });
  const wrapMissCounter = meter.createCounter('ziggurat.cache.wrap.miss', {
    description: 'Number of wrap cache misses (factory called)',
  });
  const wrapCoalesceCounter = meter.createCounter('ziggurat.cache.wrap.coalesce', {
    description: 'Number of coalesced wrap requests (stampede prevention)',
  });
  const durationHistogram = meter.createHistogram('ziggurat.cache.duration', {
    description: 'Duration of cache operations in milliseconds',
    unit: 'ms',
  });
  const factoryDurationHistogram = meter.createHistogram('ziggurat.cache.wrap.factory_duration', {
    description: 'Duration of wrap factory calls in milliseconds',
    unit: 'ms',
  });
  const mgetCounter = meter.createCounter('ziggurat.cache.mget', {
    description: 'Number of cache mget operations',
  });
  const msetCounter = meter.createCounter('ziggurat.cache.mset', {
    description: 'Number of cache mset operations',
  });
  const mdelCounter = meter.createCounter('ziggurat.cache.mdel', {
    description: 'Number of cache mdel operations',
  });

  return {
    hitCounter,
    missCounter,
    setCounter,
    deleteCounter,
    errorCounter,
    backfillCounter,
    wrapHitCounter,
    wrapMissCounter,
    wrapCoalesceCounter,
    durationHistogram,
    factoryDurationHistogram,
    mgetCounter,
    msetCounter,
    mdelCounter,
  };
}

export function instrumentCacheManager(
  cacheManager: CacheManager,
  options?: InstrumentationOptions,
): () => void {
  const meterName = options?.meterName ?? 'ziggurat';
  let provider: MeterProvider | undefined;
  let instruments: ReturnType<typeof createInstruments> | undefined;
  /** The instruments for the currently registered global MeterProvider. */
  const current = (): ReturnType<typeof createInstruments> => {
    const registered = metrics.getMeterProvider();
    if (instruments === undefined || registered !== provider) {
      provider = registered;
      instruments = createInstruments(registered.getMeter(meterName));
    }
    return instruments;
  };

  const unsubscribers: Array<() => void> = [];

  unsubscribers.push(
    cacheManager.on('hit', (e) => {
      const attributes = withNamespace(e.namespace, {
        'cache.layer': e.layerName,
        'cache.layer_index': e.layerIndex,
        'cache.operation': 'get',
      });
      current().hitCounter.add(1, attributes);
      current().durationHistogram.record(e.durationMs, attributes);
    }),
  );

  unsubscribers.push(
    cacheManager.on('miss', (e) => {
      const attributes = withNamespace(e.namespace, {
        'cache.operation': 'get',
      });
      current().missCounter.add(1, attributes);
      current().durationHistogram.record(e.durationMs, attributes);
    }),
  );

  unsubscribers.push(
    cacheManager.on('set', (e) => {
      current().setCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'set' }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('delete', (e) => {
      current().deleteCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'delete' }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('error', (e) => {
      current().errorCounter.add(
        1,
        withNamespace(e.namespace, {
          'cache.layer': e.layerName,
          'cache.layer_index': e.layerIndex,
          'cache.operation': e.operation,
        }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('backfill', (e) => {
      current().backfillCounter.add(
        1,
        withNamespace(e.namespace, {
          'cache.source_layer': e.sourceLayerName,
          'cache.source_layer_index': e.sourceLayerIndex,
        }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('wrap:hit', (e) => {
      current().wrapHitCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'wrap' }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('wrap:miss', (e) => {
      current().wrapMissCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'wrap' }),
      );
      current().factoryDurationHistogram.record(e.factoryDurationMs, withNamespace(e.namespace));
    }),
  );

  unsubscribers.push(
    cacheManager.on('wrap:coalesce', (e) => {
      current().wrapCoalesceCounter.add(1, withNamespace(e.namespace));
    }),
  );

  unsubscribers.push(
    cacheManager.on('mget', (e) => {
      const attributes = withNamespace(e.namespace, {
        'cache.operation': 'mget',
      });
      current().mgetCounter.add(1, withNamespace(e.namespace));
      if (e.hitCount > 0) {
        current().hitCounter.add(e.hitCount, attributes);
      }
      if (e.missCount > 0) {
        current().missCounter.add(e.missCount, attributes);
      }
      current().durationHistogram.record(e.durationMs, attributes);
    }),
  );

  unsubscribers.push(
    cacheManager.on('mset', (e) => {
      current().msetCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'mset' }),
      );
    }),
  );

  unsubscribers.push(
    cacheManager.on('mdel', (e) => {
      current().mdelCounter.add(1, withNamespace(e.namespace));
      current().durationHistogram.record(
        e.durationMs,
        withNamespace(e.namespace, { 'cache.operation': 'mdel' }),
      );
    }),
  );

  return () => {
    for (const unsub of unsubscribers) {
      unsub();
    }
  };
}
