import { describe, it, expect, beforeEach } from 'vitest';
import type { Cluster } from 'ioredis';
import { RedisAdapter } from '../../src/redis-adapter.js';

/**
 * Stand-in for ioredis's Cluster over two masters. Like the real client it
 * refuses pipelines and multi-key commands whose keys live on different
 * nodes, applies keyPrefix to key arguments, and scans one node at a time.
 */
function createFakeCluster(keyPrefix = '') {
  const nodes = [new Map<string, string>(), new Map<string, string>()];
  const nodeFor = (key: string) => nodes[(key.codePointAt(key.length - 1) ?? 0) % 2];
  const kp = (key: string) => keyPrefix + key;
  const crossSlot = () => {
    throw new Error('All keys in the pipeline should belong to the same slots allocation group');
  };
  const failing = new Set<string>();
  const client = {
    isCluster: true,
    options: { keyPrefix },
    get: async (key: string) => {
      if (failing.has(key)) throw new Error('node down');
      return nodeFor(kp(key)).get(kp(key)) ?? null;
    },
    set: async (key: string, value: string) => {
      nodeFor(kp(key)).set(kp(key), value);
      return 'OK';
    },
    psetex: async (key: string, _ms: number, value: string) => {
      nodeFor(kp(key)).set(kp(key), value);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      if (keys.length > 1) crossSlot();
      return nodeFor(kp(keys[0])).delete(kp(keys[0])) ? 1 : 0;
    },
    pipeline: crossSlot,
    scan: crossSlot,
    nodes: (role: string) => {
      expect(role).toBe('master');
      return nodes.map((store) => ({
        scan: async (_cursor: string, _match: string, pattern: string) => [
          '0',
          [...store.keys()].filter((k) => k.startsWith(pattern.slice(0, -1))),
        ],
      }));
    },
  };
  return { client: client as unknown as Cluster, nodes, failing };
}

describe('RedisAdapter on a Redis Cluster', () => {
  const keys = ['k1', 'k2', 'k3', 'k4'];
  let cluster: ReturnType<typeof createFakeCluster>;
  let adapter: RedisAdapter;

  beforeEach(async () => {
    cluster = createFakeCluster();
    adapter = new RedisAdapter({ client: cluster.client, prefix: 'app:' });
    await adapter.mset(keys.map((key) => ({ key, value: key })));
  });

  it('mset() and mget() work across nodes', async () => {
    expect(cluster.nodes.map((n) => n.size)).toEqual([2, 2]);
    const found = await adapter.mget([...keys, 'missing']);
    expect([...found.keys()].sort()).toEqual(keys);
  });

  it('mget() returns partial results when one node fails, and rejects when all do', async () => {
    cluster.failing.add('app:k1');
    expect((await adapter.mget(keys)).size).toBe(3);
    for (const key of keys) cluster.failing.add(`app:${key}`);
    await expect(adapter.mget(keys)).rejects.toThrow(AggregateError);
  });

  it('mdel() deletes keys on every node', async () => {
    await adapter.mdel(['k1', 'k2']);
    expect((await adapter.keys()).sort()).toEqual(['k3', 'k4']);
  });

  it('keys() lists every node', async () => {
    expect((await adapter.keys()).sort()).toEqual(keys);
  });

  it('clear() empties every node but keeps other keys', async () => {
    cluster.nodes[0].set('other:1', 'x');
    cluster.nodes[1].set('other:2', 'x');
    await adapter.clear();
    expect(cluster.nodes.map((n) => [...n.keys()])).toEqual([['other:1'], ['other:2']]);
  });

  it("honors the cluster client's keyPrefix", async () => {
    const prefixed = createFakeCluster('tenant:');
    const a = new RedisAdapter({ client: prefixed.client, prefix: 'app:' });
    await a.mset(keys.map((key) => ({ key, value: key })));
    expect((await a.keys()).sort()).toEqual(keys);
    await a.clear();
    expect(prefixed.nodes.map((n) => n.size)).toEqual([0, 0]);
  });
});
