import { describe, it, expect, vi } from 'vitest';
import { CacheManager } from '../../src/cache-manager.js';
import { MemoryAdapter } from '../../src/memory-adapter.js';
import type { CacheEntry } from '../../src/types.js';

const TIMED_OUT = Symbol('timed out');

/** Resolves to TIMED_OUT instead of hanging the test when p never settles. */
function within<T>(p: Promise<T>, ms = 200): Promise<T | typeof TIMED_OUT> {
  return Promise.race([
    p,
    new Promise<typeof TIMED_OUT>((resolve) => {
      setTimeout(() => {
        resolve(TIMED_OUT);
      }, ms);
    }),
  ]);
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A memory layer whose reads capture their result, then wait for the gate. */
class GatedReadAdapter extends MemoryAdapter {
  gate = gate();
  override async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const entry = await super.get<T>(key);
    await this.gate.opened;
    return entry;
  }
}

describe('wrap() re-entrancy', () => {
  it('runs a nested factory for the key being computed instead of deadlocking', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const result = await within(cache.wrap('k', () => cache.wrap('k', async () => 'inner')));
    expect(result).toBe('inner');
    expect((await cache.get('k'))?.value).toBe('inner');
  });

  it('detects re-entry through another key', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const result = await within(
      cache.wrap('a', () => cache.wrap('b', () => cache.wrap('a', async () => 'deep'))),
    );
    expect(result).toBe('deep');
  });

  it('breaks a cycle between two keys computed concurrently', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const results = await within(
      Promise.all([
        cache.wrap('a', () => cache.wrap('b', async () => 'b-for-a')),
        cache.wrap('b', () => cache.wrap('a', async () => 'a-for-b')),
      ]),
    );
    expect(results).not.toBe(TIMED_OUT);
  });

  it('breaks a cycle that spans two managers', async () => {
    const one = new CacheManager({ layers: [new MemoryAdapter()] });
    const two = new CacheManager({ layers: [new MemoryAdapter()] });
    const result = await within(
      one.wrap('k', () => two.wrap('k', () => one.wrap('k', async () => 'ok'))),
    );
    expect(result).toBe('ok');
  });

  it('still coalesces nested wraps of a different key', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const shared = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'shared';
    });
    await Promise.all([
      cache.wrap('a', () => cache.wrap('shared', shared)),
      cache.wrap('b', () => cache.wrap('shared', shared)),
    ]);
    expect(shared).toHaveBeenCalledTimes(1);
  });

  it('uses the cache normally in work that outlives the factory that started it', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const release = gate();
    let detached: Promise<string> | undefined;
    await cache.wrap('k', async () => {
      detached = release.opened.then(() => cache.wrap('k', async () => 'recomputed'));
      return 'first';
    });
    release.open();
    expect(await detached).toBe('first');
  });
});

describe('stampede.maxJoinAgeMs', () => {
  it('lets a later caller start over once the operation in progress is too old', async () => {
    const cache = new CacheManager({
      layers: [new MemoryAdapter()],
      stampede: { maxJoinAgeMs: 20 },
    });
    void cache.wrap('k', () => new Promise<string>(() => undefined));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await within(cache.wrap('k', async () => 'fresh'))).toBe('fresh');
  });

  it('joins the newest operation, and mutations still fence the old one', async () => {
    const cache = new CacheManager({
      layers: [new MemoryAdapter()],
      stampede: { maxJoinAgeMs: 20 },
    });
    const slow = gate();
    const old = cache.wrap('k', async () => {
      await slow.opened;
      return 'old';
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const newer = gate();
    const second = cache.wrap('k', async () => {
      await newer.opened;
      return 'second';
    });
    const thirdFactory = vi.fn(async () => 'third');
    const third = cache.wrap('k', thirdFactory);
    await cache.set('k', 'written');
    slow.open();
    newer.open();
    expect(await Promise.all([old, second, third])).toEqual(['old', 'second', 'second']);
    expect(thirdFactory).not.toHaveBeenCalled();
    expect((await cache.get('k'))?.value).toBe('written');
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects %s', (maxJoinAgeMs) => {
    expect(
      () => new CacheManager({ layers: [new MemoryAdapter()], stampede: { maxJoinAgeMs } }),
    ).toThrow(/maxJoinAgeMs/);
  });
});

describe('backfill fencing', () => {
  async function setup() {
    const l1 = new MemoryAdapter();
    const l2 = new GatedReadAdapter();
    await l2.set('k', 'old');
    const cache = new CacheManager({ layers: [l1, l2], syncBackfill: true });
    return { l1, l2, cache };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('get() does not restore a key deleted while it was reading', async () => {
    const { l1, l2, cache } = await setup();
    const read = cache.get('k');
    await tick();
    await cache.delete('k');
    l2.gate.open();
    expect((await read)?.value).toBe('old');
    expect(await l1.get('k')).toBeNull();
  });

  it('wrap() does not restore a key deleted while it was reading', async () => {
    const { l1, l2, cache } = await setup();
    const read = cache.wrap('k', async () => 'computed');
    await tick();
    await cache.mdel(['k']);
    l2.gate.open();
    await read;
    expect(await l1.get('k')).toBeNull();
  });

  it('mget() skips only the keys that were mutated', async () => {
    const { l1, l2, cache } = await setup();
    await l2.set('other', 'kept');
    const read = cache.mget(['k', 'other']);
    await tick();
    await cache.set('k', 'new');
    l2.gate.open();
    await read;
    expect((await l1.get('k'))?.value).toBe('new');
    expect((await l1.get('other'))?.value).toBe('kept');
  });

  it('does not backfill from a read that began while a delete was still running', async () => {
    const { l1, l2, cache } = await setup();
    l2.gate.open();
    const slowDelete = gate();
    const realDelete = l2.delete.bind(l2);
    l2.delete = async (key) => {
      await slowDelete.opened;
      await realDelete(key);
    };
    const deletion = cache.delete('k');
    await tick();
    await cache.get('k');
    slowDelete.open();
    await deletion;
    expect(await l1.get('k')).toBeNull();
  });

  it('fences every concurrent read of the key', async () => {
    const { l1, l2, cache } = await setup();
    const reads = [cache.get('k'), cache.get('k')];
    await tick();
    await cache.delete('k');
    l2.gate.open();
    await Promise.all(reads);
    expect(await l1.get('k')).toBeNull();
  });

  it('keeps fencing until the last of several overlapping deletes has finished', async () => {
    const l1 = new MemoryAdapter();
    const l2 = new MemoryAdapter();
    const gates = [gate(), gate()];
    let calls = 0;
    l2.delete = async () => {
      await gates[calls++].opened;
    };
    await l2.set('k', 'old');
    const cache = new CacheManager({ layers: [l1, l2], syncBackfill: true });
    const first = cache.delete('k');
    const second = cache.delete('k');
    gates[0].open();
    await first;
    expect((await cache.get('k'))?.value).toBe('old');
    expect(await l1.has('k')).toBe(false);
    gates[1].open();
    await second;
    await cache.get('k');
    expect(await l1.has('k')).toBe(true);
  });

  it('backfills normally again after the mutation has finished', async () => {
    const { l1, l2, cache } = await setup();
    l2.gate.open();
    await cache.delete('k');
    await l2.set('k', 'later');
    await cache.get('k');
    expect((await l1.get('k'))?.value).toBe('later');
  });
});

describe('ttlMs validation', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'wrap() rejects ttlMs %s without running the factory',
    async (ttlMs) => {
      const cache = new CacheManager({ layers: [new MemoryAdapter()] });
      const factory = vi.fn(async () => 1);
      await expect(cache.wrap('k', factory, ttlMs)).rejects.toThrow(/ttlMs/);
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it('set() rejects a non-finite ttlMs and leaves the old value', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    await cache.set('k', 'old');
    await expect(cache.set('k', 'new', Number.NaN)).rejects.toThrow(/ttlMs/);
    expect((await cache.get('k'))?.value).toBe('old');
  });

  it('mset() rejects before writing any entry', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    await expect(
      cache.mset([
        { key: 'a', value: 1 },
        { key: 'b', value: 2, ttlMs: Number.NaN },
      ]),
    ).rejects.toThrow(/ttlMs/);
    expect(await cache.get('a')).toBeNull();
  });
});

describe("strictWrites: 'all'", () => {
  function withFailingL2(strictWrites: boolean | 'all') {
    const l2 = new MemoryAdapter();
    const down = () => Promise.reject(new Error('down'));
    l2.delete = down;
    l2.set = down;
    l2.mset = down;
    l2.mdel = down;
    return new CacheManager({ layers: [new MemoryAdapter(), l2], strictWrites });
  }

  it('rejects every mutation that any layer failed', async () => {
    const cache = withFailingL2('all');
    await expect(cache.delete('k')).rejects.toThrow(/1 of 2 cache layer\(s\) failed during delete/);
    await expect(cache.set('k', 1)).rejects.toThrow(AggregateError);
    await expect(cache.mset([{ key: 'k', value: 1 }])).rejects.toThrow(AggregateError);
    await expect(cache.mdel(['k'])).rejects.toThrow(AggregateError);
  });

  it('true still tolerates a partial failure', async () => {
    await expect(withFailingL2(true).delete('k')).resolves.toBeUndefined();
  });
});

describe('layers that throw synchronously', () => {
  function broken(): MemoryAdapter {
    const adapter = new MemoryAdapter();
    const boom = (): never => {
      throw new Error('sync');
    };
    adapter.set = boom;
    adapter.delete = boom;
    adapter.mset = boom;
    adapter.mdel = boom;
    return adapter;
  }

  it('are isolated on every write and on backfill', async () => {
    const l2 = new MemoryAdapter();
    await l2.set('stored', 'v');
    const cache = new CacheManager({ layers: [broken(), l2], syncBackfill: true });
    expect((await cache.get('stored'))?.value).toBe('v');
    expect((await cache.mget(['stored'])).get('stored')?.value).toBe('v');
    expect(await cache.wrap('w', async () => 'computed')).toBe('computed');
    expect((await l2.get('w'))?.value).toBe('computed');
    await cache.mset([{ key: 'm', value: 1 }]);
    await cache.mdel(['m']);
    await cache.delete('stored');
    expect(await l2.get('stored')).toBeNull();
  });
});

describe('close() draining', () => {
  function slowLayer(release: Promise<void>) {
    const layer = new MemoryAdapter();
    const realSet = layer.set.bind(layer);
    layer.set = async (key, value, ttlMs) => {
      await release;
      await realSet(key, value, ttlMs);
    };
    return layer;
  }

  it('waits for background wrap() writes', async () => {
    const release = gate();
    const layer = slowLayer(release.opened);
    const cache = new CacheManager({ layers: [layer], wrapWrites: 'background' });
    await cache.wrap('k', async () => 1);
    const closing = cache.close();
    expect(await within(closing, 20)).toBe(TIMED_OUT);
    release.open();
    await closing;
    expect((await layer.get('k'))?.value).toBe(1);
  });

  it('waits for background backfills', async () => {
    const release = gate();
    const l1 = slowLayer(release.opened);
    const l2 = new MemoryAdapter();
    await l2.set('k', 1);
    const cache = new CacheManager({ layers: [l1, l2] });
    await cache.get('k');
    const closing = cache.close();
    expect(await within(closing, 20)).toBe(TIMED_OUT);
    release.open();
    await closing;
    expect((await l1.get('k'))?.value).toBe(1);
  });

  it('gives up after drainTimeoutMs and still disposes the layers', async () => {
    const layer = slowLayer(new Promise(() => undefined));
    const dispose = vi.spyOn(layer, 'dispose');
    const cache = new CacheManager({ layers: [layer], wrapWrites: 'background' });
    await cache.wrap('k', async () => 1);
    expect(await within(cache.close({ drainTimeoutMs: 10 }))).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('events describe what was stored', () => {
  it('set(undefined) emits no set event', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const onSet = vi.fn();
    cache.on('set', onSet);
    await cache.set('k', undefined);
    expect(onSet).not.toHaveBeenCalled();
  });

  it('mset counts only the entries it stored', async () => {
    const cache = new CacheManager({ layers: [new MemoryAdapter()] });
    const counts: number[] = [];
    cache.on('mset', (e) => counts.push(e.keyCount));
    await cache.mset([
      { key: 'a', value: 1 },
      { key: 'b', value: undefined },
    ]);
    await cache.mset([{ key: 'b', value: undefined }]);
    expect(counts).toEqual([1]);
  });

  it('backfill names only the layers that accepted the copy', async () => {
    const failing = new MemoryAdapter();
    const down = () => Promise.reject(new Error('down'));
    failing.set = down;
    failing.mset = down;
    const good = new MemoryAdapter();
    const source = new MemoryAdapter();
    await source.set('k', 1);
    const cache = new CacheManager({ layers: [failing, good, source], syncBackfill: true });
    const targets: string[][] = [];
    cache.on('backfill', (e) => targets.push(e.targetLayerNames));
    await cache.get('k');
    await good.delete('k');
    await cache.mget(['k']);
    expect(targets).toEqual([['memory'], ['memory']]);

    const allFail = new CacheManager({ layers: [failing, source], syncBackfill: true });
    const onBackfill = vi.fn();
    allFail.on('backfill', onBackfill);
    await allFail.get('k');
    expect(onBackfill).not.toHaveBeenCalled();
  });

  it('batch errors list the keys and keep the joined key short', async () => {
    const layer = new MemoryAdapter();
    const down = () => Promise.reject(new Error('down'));
    layer.mget = down;
    layer.mdel = down;
    const cache = new CacheManager({ layers: [layer] });
    const errors: Array<{ key: string; keys?: readonly string[] }> = [];
    cache.on('error', (e) => errors.push(e));
    const keys = Array.from({ length: 1000 }, (_, i) => `key${String(i)}`);
    await cache.mget(keys);
    await cache.mdel(keys);
    await cache.mdel(['a', 'b']);
    expect(errors.map((e) => e.keys)).toEqual([keys, keys, ['a', 'b']]);
    expect(errors[0].key).toMatch(/^key0,.*\(\+990 more\)$/);
    expect(errors[2].key).toBe('a,b');
  });
});
